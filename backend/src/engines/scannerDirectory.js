/**
 * scannerDirectory.js — metadata + tri-state criteria for all 29 screeners.
 *
 * Each criterion's `pass(facts)` returns true, false, or null. Null means the
 * required input was unavailable and is never treated as a pass or a fail.
 * `actual(facts)` is for display only and may return a string for special
 * values (for example "Infinity" interest cover, or an F-score summary).
 */

'use strict';

const NO_PLEDGE_DATA = 'Pledged percentage is not exposed by the public Screener page; the criterion stays unknown unless real pledge data is populated.';

function isNumber(v) {
  return typeof v === 'number' && !Number.isNaN(v);
}

function compareNum(a, op, b) {
  if (a == null || b == null || !isNumber(a) || !isNumber(b)) return null;
  switch (op) {
    case '>': return a > b;
    case '>=': return a >= b;
    case '<': return a < b;
    case '<=': return a <= b;
    case '==': return a === b;
    default: throw new Error(`unknown op: ${op}`);
  }
}

function compareFacts(leftKey, op, rightKey) {
  return (f) => compareNum(f[leftKey], op, f[rightKey]);
}

function actualValue(key) {
  return (f) => {
    const v = f[key];
    if (v === Infinity) return 'Infinity';
    return v === undefined ? null : v;
  };
}

function numCriterion(key, label, op, threshold, expected) {
  return {
    key,
    label,
    expected: expected || `${label} ${op} ${threshold}`,
    actual: actualValue(key),
    pass: (f) => compareNum(f[key], op, threshold),
  };
}

function compareCriterion(key, label, leftKey, op, rightKey, expected) {
  return {
    key,
    label,
    expected,
    actual: (f) => {
      const l = f[leftKey];
      const r = f[rightKey];
      if (l == null || r == null) return null;
      const fmt = (v) => (v === Infinity ? 'Infinity' : v);
      return `${fmt(l)} vs ${fmt(r)}`;
    },
    pass: compareFacts(leftKey, op, rightKey),
  };
}

function boolOrExpr(key, label, expected, actualFn, passFn, detailFn) {
  const c = {
    key,
    label,
    expected,
    actual: actualFn,
    pass: (f) => {
      const v = passFn(f);
      if (v == null) return null;
      return v === true;
    },
  };
  if (detailFn) c.detail = detailFn;
  return c;
}

function infOrNum(key) {
  return (f) => (f[key] === Infinity ? 'Infinity (no interest expense)' : f[key]);
}

const MAGIC_EXCLUDED_SECTORS = ['Banking', 'NBFC', 'Housing Finance', 'Insurance', 'Power'];

const DEFINITIONS = [
  // ───────────────────────── Long-term / fundamental ─────────────────────────
  {
    id: 'qglp-core',
    code: 'L1',
    name: 'QGLP Core',
    category: 'fundamental',
    source: 'Raamdeo Agrawal — Quality, Growth, Longevity & Price',
    horizon: '3–5+ years',
    summary: 'High-return, high-growth businesses bought at a sensible price with a conservative balance sheet.',
    evidence: 'Motilal Oswal’s 30th Wealth Creation Study (2020–2025) reported that ₹10m invested in its top 10 fastest wealth creators would have grown to ₹240m (88% CAGR), versus 24% CAGR for the Nifty Total Return Index; a 10x in 10 years requires about 26% CAGR. These are historical study observations, not live validation of this screen.',
    caveat: 'QGLP is a qualitative judgment framework. This scanner is only a numerical proxy: it does not judge management quality, longevity, or whether the current P/E is sensible. Past wealth-creation studies are not a live validation of these thresholds.',
    manualChecks: ['Management quality and capital-allocation record', 'Whether growth is structural or cyclical', 'Valuation versus growth (PEG and DCF sanity check)', 'Related-party transactions and accounting quality'],
    dataNotes: 'ROCE/ROE, market cap and dividend yield come from Screener top ratios; growth uses Screener’s compounded ranges with a CAGR fallback.',
    rules: ['ROCE > 20%', 'Profit growth 5Y > 18%', 'Sales growth 5Y > 15%', 'Debt to equity < 0.5', 'Market capitalisation > ₹500 Cr'],
    criteria: [
      numCriterion('rocePct', 'ROCE', '>', 20, 'ROCE > 20%'),
      numCriterion('profitGrowth5Pct', 'Profit growth (5Y)', '>', 18, 'Profit growth 5Y > 18%'),
      numCriterion('salesGrowth5Pct', 'Sales growth (5Y)', '>', 15, 'Sales growth 5Y > 15%'),
      numCriterion('debtToEquity', 'Debt to equity', '<', 0.5, 'Debt to equity < 0.5'),
      numCriterion('marketCapCr', 'Market capitalisation', '>', 500, 'Market capitalisation > ₹500 Cr'),
    ],
  },
  {
    id: 'consistent-compounder',
    code: 'L2',
    name: 'Consistent Compounders',
    category: 'fundamental',
    source: 'Coffee Can / long-duration compounding (Saurabh Mukherjea-style)',
    horizon: '5–10+ years',
    summary: 'Businesses that have sustained high returns on capital and double-digit growth for a full decade.',
    evidence: 'The Coffee Can portfolio approach (Mukherjea) argues for buying high-quality compounders and holding for a decade; the 10-year growth and average-ROCE requirements encode that persistence rather than a single good year.',
    caveat: 'Ten-year averages can be flattered by one exceptional year and ignore valuation. A company that passed yesterday may be expensive today; the numeric thresholds are a research shortlist, not a recommendation.',
    manualChecks: ['Reinvestment runway and whether ROE is rising or mean-reverting', 'Balance-sheet leverage off the reported page', 'Valuation at entry', 'Governance and promoter track record'],
    dataNotes: 'Average ROCE 10Y is the arithmetic mean of Screener’s annual ROCE % row; it stays unknown when the row is absent (for example, some banks).',
    rules: ['ROCE > 18%', 'Average ROCE 10Y > 18%', 'Profit growth 10Y > 15%', 'Sales growth 10Y > 12%'],
    criteria: [
      numCriterion('rocePct', 'ROCE', '>', 18, 'ROCE > 18%'),
      numCriterion('avgRoce10YPct', 'Average ROCE (10Y)', '>', 18, 'Average ROCE 10Y > 18%'),
      numCriterion('profitGrowth10Pct', 'Profit growth (10Y)', '>', 15, 'Profit growth 10Y > 15%'),
      numCriterion('salesGrowth10Pct', 'Sales growth (10Y)', '>', 12, 'Sales growth 10Y > 12%'),
    ],
  },
  {
    id: 'earnings-acceleration',
    code: 'L3',
    name: 'Earnings Acceleration',
    category: 'fundamental',
    source: 'Growth inflection — recent growth outpacing the longer trend',
    horizon: '2–5 years',
    summary: 'Operating leverage is showing up: 3-year growth beats 5-year growth while margins expand above their own norm.',
    evidence: 'Earnings acceleration is a common feature of growth-inflection strategies (similar in spirit to CANSLIM’s current-quarter emphasis), but the academic evidence is mixed and sensitive to the starting point of the growth window.',
    caveat: 'A short 3-year window can be flattered by a low base or one-off gains. OPM is an accounting margin and can be distorted by reclassification; verify cash conversion.',
    manualChecks: ['Is the acceleration from volume, price, mix, or one-offs?', 'Operating cash flow versus reported profit', 'Capacity utilisation and demand visibility'],
    dataNotes: 'Compares Screener’s 3Y and 5Y compounded profit growth and current annual OPM against the arithmetic mean of the last 5 annual OPM readings.',
    rules: ['Profit growth 3Y > Profit growth 5Y', 'Sales growth 3Y > 15%', 'OPM > Average OPM 5Y'],
    criteria: [
      compareCriterion('profitAccelerating', 'Profit growth acceleration', 'profitGrowth3Pct', '>', 'profitGrowth5Pct', 'Profit growth 3Y > Profit growth 5Y'),
      numCriterion('salesGrowth3Pct', 'Sales growth (3Y)', '>', 15, 'Sales growth 3Y > 15%'),
      compareCriterion('opmAbove5YAvg', 'OPM versus 5Y average', 'opmPct', '>', 'avgOpm5YPct', 'OPM > Average OPM 5Y'),
    ],
  },
  {
    id: 'lynch-garp',
    code: 'L4',
    name: 'Lynch GARP',
    category: 'fundamental',
    source: 'Peter Lynch — Growth at a Reasonable Price',
    horizon: '3–5 years',
    summary: 'Reasonably priced growers with modest leverage and enough size to avoid micro-cap noise.',
    evidence: 'Peter Lynch popularised comparing a company’s P/E with its expected growth rate (the “PEG” heuristic) in One Up on Wall Street; it is a widely used practitioner rule rather than a proven standalone factor.',
    caveat: 'PEG is only as good as the growth estimate. Here it uses reported 3-year historical profit growth, which can diverge sharply from forward growth and is meaningless for cyclical troughs.',
    manualChecks: ['Durability of the growth rate used in PEG', 'One-off items in the latest three years', 'Inventory and receivables build-up'],
    dataNotes: 'PEG = Stock P/E ÷ profit growth 3Y (Screener formula). Uses reported top-ratio P/E; P/E can be distorted by one-off losses.',
    rules: ['PEG ratio < 1', 'Profit growth 3Y > 15%', 'Debt to equity < 1', 'Market capitalisation > ₹300 Cr', 'PEG = Stock P/E ÷ Profit growth 3Y'],
    criteria: [
      numCriterion('pegRatio', 'PEG ratio', '<', 1, 'PEG ratio < 1 (Stock P/E ÷ Profit growth 3Y)'),
      numCriterion('profitGrowth3Pct', 'Profit growth (3Y)', '>', 15, 'Profit growth 3Y > 15%'),
      numCriterion('debtToEquity', 'Debt to equity', '<', 1, 'Debt to equity < 1'),
      numCriterion('marketCapCr', 'Market capitalisation', '>', 300, 'Market capitalisation > ₹300 Cr'),
    ],
  },
  {
    id: 'operating-leverage-inflection',
    code: 'L5',
    name: 'Operating Leverage Inflection',
    category: 'fundamental',
    source: 'Margin operating leverage with intact debt service',
    horizon: '2–5 years',
    summary: 'Sales are growing, profit is growing faster, and interest cover is comfortable enough to survive a wobble.',
    evidence: 'Operating leverage is a textbook driver of margin expansion: once fixed costs are covered, incremental revenue drops disproportionately to operating profit. The screen is a practitioner proxy for that inflection.',
    caveat: 'Profit growing faster than sales can also come from other income, tax changes, or cost cuts rather than operating leverage. Always read the P&L drivers.',
    manualChecks: ['Gross-margin and employee-cost trends', 'Other income contribution to PBT', 'Capex plans and capacity constraints'],
    dataNotes: 'Interest coverage = (latest fiscal-year PBT + interest expense) ÷ interest expense. If interest expense is reported as zero and EBIT is positive it is displayed as Infinity (mathematically debt-free on that metric).',
    rules: ['Sales growth 3Y > 12%', 'Profit growth 3Y > Sales growth 3Y', 'Interest coverage > 4× (latest FY EBIT ÷ interest)'],
    criteria: [
      numCriterion('salesGrowth3Pct', 'Sales growth (3Y)', '>', 12, 'Sales growth 3Y > 12%'),
      compareCriterion('profitBeatsSales3Y', 'Profit growth (3Y) versus sales growth (3Y)', 'profitGrowth3Pct', '>', 'salesGrowth3Pct', 'Profit growth 3Y > Sales growth 3Y'),
      {
        key: 'interestCoverage',
        label: 'Interest coverage',
        expected: 'Interest coverage > 4× (latest FY (PBT + interest) ÷ interest)',
        actual: infOrNum('interestCoverage'),
        pass: (f) => compareNum(f.interestCoverage, '>', 4),
      },
    ],
  },
  {
    id: 'smile-screen',
    code: 'L6',
    name: 'SMILE Screen',
    category: 'fundamental',
    source: 'Vijay Kedia — Small, Medium, Increasing, Large, Expanding (SMILE)',
    horizon: '3–5 years',
    summary: 'Small-to-mid caps with high returns, strong growth, skin in the game, and no pledged promoter shares.',
    evidence: 'Vijay Kedia’s SMILE framework is a practitioner small-cap methodology focused on size headroom, earnings growth and promoter conviction. There is no published peer-reviewed backtest of these exact thresholds.',
    caveat: 'Small and mid caps carry liquidity and governance risk. Pledge data is not exposed by the public Screener page, so this scanner will usually report insufficient data rather than assume zero pledge.',
    manualChecks: ['Promoter pledge and shareholding structure from exchange filings', 'Liquidity and free float', 'Related-party transactions and receivable quality'],
    dataNotes: NO_PLEDGE_DATA,
    rules: ['Market capitalisation between ₹300 Cr and ₹3,000 Cr', 'ROCE > 18%', 'Sales growth 3Y > 20%', 'Promoter holding > 50%', 'Pledged percentage < 5%'],
    criteria: [
      {
        key: 'marketCapRange',
        label: 'Market capitalisation between ₹300 Cr and ₹3,000 Cr',
        expected: '₹300 Cr ≤ Market capitalisation ≤ ₹3,000 Cr',
        actual: actualValue('marketCapCr'),
        pass: (f) => {
          const a = compareNum(f.marketCapCr, '>=', 300);
          const b = compareNum(f.marketCapCr, '<=', 3000);
          if (a === false || b === false) return false;
          if (a === true && b === true) return true;
          return null;
        },
      },
      numCriterion('rocePct', 'ROCE', '>', 18, 'ROCE > 18%'),
      numCriterion('salesGrowth3Pct', 'Sales growth (3Y)', '>', 20, 'Sales growth 3Y > 20%'),
      numCriterion('promoterHoldingPct', 'Promoter holding', '>', 50, 'Promoter holding > 50%'),
      numCriterion('pledgedPct', 'Pledged percentage', '<', 5, 'Pledged percentage < 5%'),
    ],
  },
  {
    id: 'under-owned-gem',
    code: 'L7',
    name: 'Under-Owned Gem',
    category: 'fundamental',
    source: 'Institutional under-ownership with improving fundamentals',
    horizon: '3–5 years',
    summary: 'Profitable growers that both foreign and domestic institutions have largely ignored.',
    evidence: 'The thesis is that neglected stocks can be mispriced until institutional discovery narrows the gap; this is a common small-cap discovery heuristic rather than a documented consensus factor.',
    caveat: 'Low institutional holding may reflect genuine size, liquidity, or governance issues rather than neglect. Sector and industry data are from the universe metadata; FII/DII percentages use the latest reported quarter.',
    manualChecks: ['Why is institutional ownership low?', 'Liquidity and market-making quality', 'Any regulatory or governance overhang'],
    dataNotes: 'FII/DII holding comes from the latest quarterly shareholding column; ownership change uses the latest quarter versus the immediately previous quarter.',
    rules: ['Market capitalisation < ₹2,000 Cr', 'FII holding < 5%', 'DII holding < 5%', 'Profit growth 3Y > 20%', 'ROE > 15%'],
    criteria: [
      numCriterion('marketCapCr', 'Market capitalisation', '<', 2000, 'Market capitalisation < ₹2,000 Cr'),
      numCriterion('fiiHoldingPct', 'FII holding', '<', 5, 'FII holding < 5%'),
      numCriterion('diiHoldingPct', 'DII holding', '<', 5, 'DII holding < 5%'),
      numCriterion('profitGrowth3Pct', 'Profit growth (3Y)', '>', 20, 'Profit growth 3Y > 20%'),
      numCriterion('roePct', 'ROE', '>', 15, 'ROE > 15%'),
    ],
  },
  {
    id: 'contrarian-turnaround',
    code: 'L8',
    name: 'Contrarian Turnaround',
    category: 'fundamental',
    source: 'Beaten-down value with early earnings recovery',
    horizon: '2–4 years',
    summary: 'Stocks trading at less than half their 52-week high, lightly levered, with quarterly profit turning positive.',
    evidence: 'Deep-value and turnaround strategies have historically delivered long-run premiums (Fama–French value; distressed-asset research) but with high failure rates and long drawdowns.',
    caveat: '“Cheap for a reason” is common: a halving price can signal structural decline. Latest-quarter YoY profit can turn positive off a depressed base; a single quarter is weak evidence of a turnaround.',
    manualChecks: ['Debt maturity profile and liquidity', 'Is the profit recovery operational or one-off?', 'Any going-concern, auditor or governance flags'],
    dataNotes: 'Uses Screener top-ratio 52-week high and current price; latest-quarter profit growth is the latest quarter versus the same quarter one year earlier.',
    rules: ['Current price < 50% of 52-week high', 'Debt to equity < 1', 'Latest-quarter net profit growth (YoY) > 0%', 'Price to book < 2'],
    criteria: [
      {
        key: 'priceBelowHalf52wHigh',
        label: 'Current price versus 52-week high',
        expected: 'Current price < 50% of 52-week high',
        actual: (f) => (isNumber(f.currentPrice) && isNumber(f.high52) ? `${f.currentPrice} vs ${f.high52} (${((f.currentPrice / f.high52) * 100).toFixed(1)}%)` : null),
        pass: (f) => {
          if (!isNumber(f.currentPrice) || !isNumber(f.high52) || f.high52 <= 0) return null;
          return f.currentPrice < 0.5 * f.high52;
        },
      },
      numCriterion('debtToEquity', 'Debt to equity', '<', 1, 'Debt to equity < 1'),
      numCriterion('latestQProfitGrowthYoyPct', 'Latest-quarter net profit growth (YoY)', '>', 0, 'Latest-quarter net profit growth YoY > 0%'),
      numCriterion('priceToBook', 'Price to book', '<', 2, 'Price to book < 2'),
    ],
  },
  {
    id: 'graham-deep-value',
    code: 'L9',
    name: 'Graham Deep Value',
    category: 'fundamental',
    source: 'Benjamin Graham — defensive value and margin of safety',
    horizon: '3–5 years',
    summary: 'Low price-to-book and low P/E with a current-ratio cushion and conservative leverage.',
    evidence: 'Benjamin Graham’s Security Analysis and Intelligent Investor popularised buying below intrinsic value with a margin of safety. Deep-value and net-net strategies have academic support but can stay cheap for years.',
    caveat: 'Cheap book value can be impaired, and current ratio is from Yahoo Finance enrichment (not the Screener page); if it is unavailable the scanner reports insufficient data. No earnings-stability or dividend test is included.',
    manualChecks: ['Asset quality and off-balance-sheet liabilities', 'Earnings stability over a full cycle', 'Dividend record and management integrity'],
    dataNotes: 'Current ratio is Yahoo financialData.currentRatio (latest reported balance sheet); P/B uses current price ÷ Screener book value.',
    rules: ['Price to book < 1', 'Current ratio > 1.5', 'Debt to equity < 0.5', 'Price to earning < 12'],
    criteria: [
      numCriterion('priceToBook', 'Price to book', '<', 1, 'Price to book < 1'),
      numCriterion('currentRatio', 'Current ratio', '>', 1.5, 'Current ratio > 1.5'),
      numCriterion('debtToEquity', 'Debt to equity', '<', 0.5, 'Debt to equity < 0.5'),
      numCriterion('pe', 'Price to earning', '<', 12, 'Price to earning < 12'),
    ],
  },
  {
    id: 'buffett-moat-proxy',
    code: 'L10',
    name: 'Buffett-style Moat Proxy',
    category: 'fundamental',
    source: 'Warren Buffett — durable high-return, asset-light businesses',
    horizon: '5–10+ years',
    summary: 'High ROCE and operating margins, little debt, a long growth runway, and positive 3-year free cash flow.',
    evidence: 'Buffett’s owner’s-manual emphasis on high returns on tangible capital, low debt and durable pricing power is the conceptual basis. The screen cannot measure a moat directly.',
    caveat: 'ROCE and OPM are not a moat test; cyclical commodity firms can screen well at a cycle peak. Free cash flow is the sum of Screener’s reported annual FCF row and may be affected by classification.',
    manualChecks: ['Pricing power and customer concentration', 'Reinvestment runway', 'Capitalisation of costs and cash conversion', 'Management capital allocation'],
    dataNotes: 'FCF 3Y is the sum of the last three annual Free Cash Flow readings on Screener’s cash-flow table (not a TTM estimate).',
    rules: ['ROCE > 20%', 'Operating margin > 15%', 'Debt to equity < 0.3', 'Sales growth 10Y > 10%', 'Free cash flow 3Y > 0'],
    criteria: [
      numCriterion('rocePct', 'ROCE', '>', 20, 'ROCE > 20%'),
      numCriterion('opmPct', 'OPM', '>', 15, 'Operating margin > 15%'),
      numCriterion('debtToEquity', 'Debt to equity', '<', 0.3, 'Debt to equity < 0.3'),
      numCriterion('salesGrowth10Pct', 'Sales growth (10Y)', '>', 10, 'Sales growth 10Y > 10%'),
      numCriterion('fcf3YCr', 'Free cash flow (3Y sum)', '>', 0, 'Free cash flow 3Y > 0'),
    ],
  },
  {
    id: 'damani-patient-value',
    code: 'L11',
    name: 'Damani-style Patient Value',
    category: 'fundamental',
    source: 'Radhakishan Damani-style concentrated, low-leverage value',
    horizon: '5–10 years',
    summary: 'Promoter-led businesses generating cash, carrying little debt, and trading below the industry P/E.',
    evidence: 'Radhakishan Damani’s investing style is associated with concentrated, patient holdings in cash-generative consumer businesses bought at reasonable prices. The style is documented through interviews and portfolio disclosures, not a published backtest.',
    caveat: 'Industry P/E is the peer-table median and can be distorted by loss-making peers; a below-industry multiple can reflect slower growth. The promoter holding threshold is a skin-in-the-game proxy.',
    manualChecks: ['Promoter track record and related-party dealings', 'Why the discount to peers exists', 'Unit economics and cash conversion'],
    dataNotes: 'Industry P/E is the Screener peer-table median; FCF 5Y sums the last five annual Free Cash Flow readings. Comparison uses Screener’s reported Stock P/E.',
    rules: ['Free cash flow 5Y > 0', 'Debt to equity < 0.3', 'Promoter holding > 55%', 'Price to earning < Industry P/E'],
    criteria: [
      numCriterion('fcf5YCr', 'Free cash flow (5Y sum)', '>', 0, 'Free cash flow 5Y > 0'),
      numCriterion('debtToEquity', 'Debt to equity', '<', 0.3, 'Debt to equity < 0.3'),
      numCriterion('promoterHoldingPct', 'Promoter holding', '>', 55, 'Promoter holding > 55%'),
      compareCriterion('peBelowIndustry', 'Price to earning versus industry P/E', 'pe', '<', 'industryPe', 'Price to earning < Industry P/E'),
    ],
  },
  {
    id: 'dividend-compounders',
    code: 'L12',
    name: 'Dividend-Paying Compounders',
    category: 'fundamental',
    source: 'Total-return compounding with a dividend yield floor',
    horizon: '5+ years',
    summary: 'Cash-generative compounders that already return cash while maintaining high ROCE and growth.',
    evidence: 'Dividend paying firms have historically shown a total-return premium (especially quality dividend payers), though much of the effect overlaps with profitability and value factors.',
    caveat: 'Yield is trailing and can be high simply because the price fell. Payout sustainability is not tested; a covered call-like high yield can hide a declining business.',
    manualChecks: ['Dividend cover and payout history', 'Free cash flow backing the dividend', 'Whether the yield is a value trap'],
    dataNotes: 'Dividend yield is Screener’s trailing top-ratio value; ROCE and growth are the reported/cached values.',
    rules: ['Dividend yield > 1%', 'ROCE > 18%', 'Profit growth 5Y > 12%', 'Debt to equity < 0.5'],
    criteria: [
      numCriterion('dividendYieldPct', 'Dividend yield', '>', 1, 'Dividend yield > 1%'),
      numCriterion('rocePct', 'ROCE', '>', 18, 'ROCE > 18%'),
      numCriterion('profitGrowth5Pct', 'Profit growth (5Y)', '>', 12, 'Profit growth 5Y > 12%'),
      numCriterion('debtToEquity', 'Debt to equity', '<', 0.5, 'Debt to equity < 0.5'),
    ],
  },
  {
    id: 'piotroski-f-score',
    code: 'L13',
    name: 'Piotroski F-Score',
    category: 'fundamental',
    source: 'Joseph Piotroski (2000) — fundamental momentum in high book-to-market stocks',
    horizon: '2–3 years',
    summary: 'Cheap stocks with improving financial strength, scored out of nine accounting signals.',
    evidence: 'Piotroski (2000) found that high-F-score stocks selected from high book-to-market firms beat the market; the high-minus-low portfolio returned about 23% annualised in his 1976–1996 sample. Later replications generally report weaker but positive results.',
    caveat: 'This implementation can observe only 8 of 9 signals because prior-year current ratio is not on the public Screener/Yahoo pages. It uses OPM as a gross-margin proxy and equity capital as the share-issuance proxy. It reports F-Score ≥ 8 only when logically guaranteed, and never fills the missing signal with a guess.',
    manualChecks: ['Read the notes to accounts for one-off gains and accounting changes', 'Confirm share count from filings (equity capital can miss split/bonus histories)', 'Verify current ratio from the annual report if it matters to your decision'],
    dataNotes: 'Observed signals: positive ROA, positive CFO, higher ROA, CFO > net profit, lower borrowings/assets, no equity-capital increase, higher OPM, higher asset turnover. Current-ratio improvement is unknown. F-Score ≥ 8 passes only with at least 8 known passes; fails if even two known signals fail.',
    rules: ['Piotroski F-Score ≥ 8', 'Price to book < 3', 'Market capitalisation > ₹300 Cr'],
    criteria: [
      boolOrExpr(
        'piotroskiMeets8',
        'Piotroski F-Score',
        'F-Score ≥ 8 (requires at least 8 known passing signals; current-ratio trend unavailable)',
        (f) => {
          if (!f.piotroski) return null;
          const p = f.piotroski;
          return `${p.knownScore} known pass, ${p.failed} fail, ${p.unknown} unknown`;
        },
        (f) => f.piotroskiMeets8,
        (f) => f.piotroski || null
      ),
      numCriterion('priceToBook', 'Price to book', '<', 3, 'Price to book < 3'),
      numCriterion('marketCapCr', 'Market capitalisation', '>', 300, 'Market capitalisation > ₹300 Cr'),
    ],
  },
  {
    id: 'magic-formula',
    code: 'L14',
    name: 'Magic Formula',
    category: 'fundamental',
    source: 'Joel Greenblatt — high return on capital at a cheap earnings yield',
    horizon: '3–5 years',
    summary: 'Ranks businesses on return on capital and earnings yield; this version uses absolute floors.',
    evidence: 'Greenblatt reported the Magic Formula earned about 30.8% annualised from 1988 to 2004 versus about 12.4% for the S&P 500 in his book. Out-of-sample and live results have been weaker and sensitive to implementation.',
    caveat: 'Banks, NBFCs, housing-finance, insurance and power/utility stocks are excluded because EBIT/EV and ROCE are not comparable for them. This screen applies absolute thresholds (ROCE > 25%, earnings yield > 10%) rather than the original ranking; ranking is a different strategy from a fixed cutoff.',
    excludedSectors: MAGIC_EXCLUDED_SECTORS,
    manualChecks: ['Check one-off items in EBIT', 'Adjust enterprise value for investments and leases', 'Compare within sector, not across sectors'],
    dataNotes: 'Earnings yield = trailing EBIT (TTM PBT + TTM interest; latest FY if TTM missing) ÷ Yahoo enterprise value. Enterprise value is Yahoo defaultKeyStatistics.enterpriseValue converted from INR to ₹ Cr. Missing EV makes this scanner insufficient.',
    rules: ['ROCE > 25%', 'Earnings yield > 10% (trailing EBIT ÷ enterprise value)', 'Market capitalisation > ₹500 Cr', 'Excludes Banking, NBFC, Housing Finance, Insurance and Power'],
    criteria: [
      numCriterion('rocePct', 'ROCE', '>', 25, 'ROCE > 25%'),
      numCriterion('earningsYieldPct', 'Earnings yield', '>', 10, 'Earnings yield > 10% (trailing EBIT ÷ enterprise value)'),
      numCriterion('marketCapCr', 'Market capitalisation', '>', 500, 'Market capitalisation > ₹500 Cr'),
    ],
  },
  {
    id: 'gross-profitability',
    code: 'L15',
    name: 'Gross Profitability',
    category: 'fundamental',
    source: 'Robert Novy-Marx (2013) — gross profits-to-assets premium',
    horizon: '3–5 years',
    summary: 'Profitable, high-margin businesses that are not priced for perfection.',
    evidence: 'Novy-Marx (2013) documented that gross profits-to-assets predicts the cross-section of returns, often as strongly as book-to-market. This proxy uses ROA and OPM because a clean gross-profit series is not parsed.',
    caveat: 'ROA and OPM are only proxies for gross-profitability and are affected by depreciation, leverage and cost classification. “Quality” can underperform for long stretches, especially when expensive.',
    manualChecks: ['Gross margin trend and input-cost exposure', 'Depreciation policy and asset age', 'Valuation and expected growth'],
    dataNotes: 'Return on assets = latest fiscal-year net profit ÷ total assets; OPM is Screener’s reported annual operating margin; P/E is the top-ratio value.',
    rules: ['Return on assets > 12%', 'OPM > 15%', 'Price to earning < 30'],
    criteria: [
      numCriterion('returnOnAssetsPct', 'Return on assets', '>', 12, 'Return on assets > 12%'),
      numCriterion('opmPct', 'OPM', '>', 15, 'Operating margin > 15%'),
      numCriterion('pe', 'Price to earning', '<', 30, 'Price to earning < 30'),
    ],
  },
  {
    id: 'promoter-conviction',
    code: 'L16',
    name: 'Promoter Conviction',
    category: 'fundamental',
    source: 'High, stable, unpledged promoter ownership',
    horizon: '3–5+ years',
    summary: 'Promoters with meaningful skin in the game who have not diluted or pledged their stake over three years.',
    evidence: 'High promoter ownership is often used as an alignment signal in Indian equities. The academic evidence is mixed: promoter control can reduce agency costs but can also entrench minority-shareholder risk.',
    caveat: 'Pledge data is not exposed by the public Screener page; this scanner will report insufficient data unless pledge data is actually populated. Equity-capital-based issuance is not checked here. High promoter holding does not guarantee fair treatment of minorities.',
    manualChecks: ['Verify pledge and encumbrance from exchange filings', 'Related-party transactions and royalty payments', 'Board independence and succession'],
    dataNotes: NO_PLEDGE_DATA + ' Promoter holding is the latest reported shareholding; 3Y change is the latest March annual value minus the March value three years earlier, in percentage points.',
    rules: ['Promoter holding > 60%', 'Change in promoter holding 3Y > 0', 'Pledged percentage = 0'],
    criteria: [
      numCriterion('promoterHoldingPct', 'Promoter holding', '>', 60, 'Promoter holding > 60%'),
      numCriterion('promoterChange3YPct', 'Change in promoter holding (3Y)', '>', 0, 'Change in promoter holding 3Y > 0'),
      numCriterion('pledgedPct', 'Pledged percentage', '==', 0, 'Pledged percentage = 0'),
    ],
  },
  {
    id: 'institutional-discovery',
    code: 'L17',
    name: 'Institutional Discovery',
    category: 'fundamental',
    source: 'Early institutional accumulation (FII + DII) in mid/small caps',
    horizon: '2–4 years',
    summary: 'Both foreign and domestic institutions added to their stakes last quarter in growing smaller companies.',
    evidence: 'Institutional ownership changes are watched as a discovery/smart-money signal, but the documented abnormal-return evidence is mixed and institutions can also be late or forced sellers.',
    caveat: 'A single quarter of FII/DII change can be passive-flow noise, index inclusion, or block deals. Holding percentages are rounded and can move with denominator changes (buybacks, QIPs) even without buying.',
    manualChecks: ['Who bought and at what price (bulk/block deals)', 'Index inclusion or reclassification effects', 'Free float and liquidity'],
    dataNotes: 'FII/DII changes are the latest two quarterly shareholding columns, in percentage points. Missing either quarter makes the change unknown.',
    rules: ['Change in FII holding (QoQ) > 0', 'Change in DII holding (QoQ) > 0', 'Market capitalisation < ₹5,000 Cr', 'Profit growth 3Y > 15%'],
    criteria: [
      numCriterion('fiiChangeQoQPct', 'Change in FII holding (QoQ)', '>', 0, 'Change in FII holding QoQ > 0 percentage points'),
      numCriterion('diiChangeQoQPct', 'Change in DII holding (QoQ)', '>', 0, 'Change in DII holding QoQ > 0 percentage points'),
      numCriterion('marketCapCr', 'Market capitalisation', '<', 5000, 'Market capitalisation < ₹5,000 Cr'),
      numCriterion('profitGrowth3Pct', 'Profit growth (3Y)', '>', 15, 'Profit growth 3Y > 15%'),
    ],
  },
  {
    id: 'capital-light-compounders',
    code: 'L18',
    name: 'Capital-Light Asset Compounders',
    category: 'fundamental',
    source: 'Asset-light, high-return businesses that grow without heavy debt',
    horizon: '5+ years',
    summary: 'High ROCE and ROE with very little leverage and a long record of double-digit sales growth.',
    evidence: 'High incremental returns on capital with low capital intensity are associated with durable compounding (return on tangible capital / asset-light business models). This is a practitioner-quality factor, not a mechanical guarantee.',
    caveat: 'ROE can be boosted by buybacks or low equity; ROCE can be high in asset-light firms that nevertheless require heavy operating expenditure. No cash-conversion test is included.',
    manualChecks: ['Cash conversion and working-capital intensity', 'Organic versus acquired growth', 'Capital allocation and buyback history'],
    dataNotes: 'ROE and ROCE are Screener top ratios; debt to equity uses the latest balance-sheet borrowings divided by (equity capital + reserves).',
    rules: ['ROCE > 25%', 'ROE > 20%', 'Debt to equity < 0.2', 'Sales growth 5Y > 15%'],
    criteria: [
      numCriterion('rocePct', 'ROCE', '>', 25, 'ROCE > 25%'),
      numCriterion('roePct', 'ROE', '>', 20, 'ROE > 20%'),
      numCriterion('debtToEquity', 'Debt to equity', '<', 0.2, 'Debt to equity < 0.2'),
      numCriterion('salesGrowth5Pct', 'Sales growth (5Y)', '>', 15, 'Sales growth 5Y > 15%'),
    ],
  },
  {
    id: 'consistent-quarterly-growth',
    code: 'L19',
    name: 'Consistent Quarterly Growth',
    category: 'fundamental',
    source: 'Recent earnings momentum (growth on growth)',
    horizon: '1–3 years',
    summary: 'Strong latest-quarter sales and profit growth on top of a solid three-year record.',
    evidence: 'Earnings momentum and post-earnings-announcement drift are documented anomalies (Bernard & Thomas), though the drift is strongest over short windows and can reverse after crowded trades.',
    caveat: 'A single quarter is noisy and seasonally sensitive; the base quarter may have been unusually weak. Sales and profit figures are as reported by Screener and may not be comparable across accounting changes.',
    manualChecks: ['Seasonality and one-off base effects', 'Order book or volume/price drivers', 'Whether results beat estimates and how the stock reacted'],
    dataNotes: 'Latest-quarter YoY growth = latest quarter vs the same quarter 4 columns earlier; profit growth 3Y uses Screener’s compounded range.',
    rules: ['Latest-quarter net profit growth (YoY) > 25%', 'Latest-quarter sales growth (YoY) > 20%', 'Profit growth 3Y > 15%'],
    criteria: [
      numCriterion('latestQProfitGrowthYoyPct', 'Latest-quarter net profit growth (YoY)', '>', 25, 'Latest-quarter net profit growth YoY > 25%'),
      numCriterion('latestQSalesGrowthYoyPct', 'Latest-quarter sales growth (YoY)', '>', 20, 'Latest-quarter sales growth YoY > 20%'),
      numCriterion('profitGrowth3Pct', 'Profit growth (3Y)', '>', 15, 'Profit growth 3Y > 15%'),
    ],
  },
  {
    id: 'red-flag-eliminator',
    code: 'L20',
    name: 'Red-Flag Eliminator',
    category: 'fundamental',
    source: 'Forensic accounting hygiene checklist (quantitative first pass)',
    horizon: 'Ongoing monitoring',
    summary: 'Basic quantitative cleanliness filters, designed to be combined with manual forensic review.',
    evidence: 'The checklist draws on well-known red-flag indicators (pledged promoter shares, weak interest cover, high leverage, negative operating cash flow) highlighted in forensic-accounting literature and regulator guidance. These four filters do not constitute a validated model.',
    caveat: 'This is a first-pass hygiene screen, not proof of clean accounts. Pledge data is not exposed by the public Screener page, so the scanner will usually report insufficient data. Even when it matches, manual checks are mandatory.',
    manualChecks: ['Auditor changes or qualified opinions', 'Related-party transactions and fund diversion', 'Contingent liabilities and guarantees', 'Cash conversion, receivables and revenue recognition'],
    dataNotes: NO_PLEDGE_DATA + ' Operating cash flow is the latest fiscal-year Cash from Operating Activity; interest coverage uses latest fiscal-year (PBT + interest) ÷ interest.',
    rules: ['Pledged percentage < 10%', 'Interest coverage > 3×', 'Debt to equity < 1', 'Cash from operations last year > 0'],
    criteria: [
      numCriterion('pledgedPct', 'Pledged percentage', '<', 10, 'Pledged percentage < 10%'),
      {
        key: 'interestCoverage',
        label: 'Interest coverage',
        expected: 'Interest coverage > 3× (latest FY (PBT + interest) ÷ interest)',
        actual: infOrNum('interestCoverage'),
        pass: (f) => compareNum(f.interestCoverage, '>', 3),
      },
      numCriterion('debtToEquity', 'Debt to equity', '<', 1, 'Debt to equity < 1'),
      numCriterion('cfoLastYearCr', 'Cash from operations (last FY)', '>', 0, 'Cash from operations last year > 0'),
    ],
  },

  // ───────────────────────── Swing / technical ─────────────────────────
  {
    id: 'minervini-trend-template',
    code: 'S1',
    name: 'Minervini Trend Template',
    category: 'swing',
    source: 'Mark Minervini — Trend Template (SEPA)',
    horizon: 'Weeks to months',
    summary: 'A stock in a confirmed Stage 2 uptrend: above its key moving averages, near highs, and outperforming the index.',
    evidence: 'Minervini’s Trend Template is self-published and contest-based (US Investing Championship wins), not a peer-reviewed validated model. Momentum/trend persistence has broader academic support (Jegadeesh & Titman, 1993).',
    caveat: 'Relative strength here is a 6-month price return comparison with the Nifty 500 (^CRSLDX price index), not a percentile RS rating. The template is implemented as seven explicit checks because the 50>150>200 moving-average stack is split into two conditions; it does not time entries or exits.',
    manualChecks: ['Stage analysis and base quality', 'Volume dry-up before a breakout', 'Earnings and upcoming events'],
    dataNotes: 'Uses stored daily OHLCV via BarStore; SMA = simple moving average; 200-DMA slope is measured over 21 trading sessions (about one month). 52-week range uses high/low over the trailing 365 calendar days and requires at least 200 daily bars. RS = stock 6-month price return minus ^CRSLDX 6-month price return (182 calendar days).',
    rules: [
      'Close > 50-DMA',
      '50-DMA > 150-DMA > 200-DMA',
      '200-DMA rising versus 21 sessions ago',
      'Close ≥ 1.25 × 52-week low',
      'Close ≥ 0.75 × 52-week high',
      '6-month return > Nifty 500 6-month return',
    ],
    criteria: [
      { key: 'closeAbove50Dma', label: 'Close above 50-DMA', expected: 'Close > 50-DMA', actual: (f) => (f.close == null || f.sma50 == null ? null : `${f.close.toFixed(2)} vs ${f.sma50.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.sma50) },
      { key: 'sma50Above150', label: '50-DMA above 150-DMA', expected: '50-DMA > 150-DMA', actual: (f) => (f.sma50 == null || f.sma150 == null ? null : `${f.sma50.toFixed(2)} vs ${f.sma150.toFixed(2)}`), pass: (f) => compareNum(f.sma50, '>', f.sma150) },
      { key: 'sma150Above200', label: '150-DMA above 200-DMA', expected: '150-DMA > 200-DMA', actual: (f) => (f.sma150 == null || f.sma200 == null ? null : `${f.sma150.toFixed(2)} vs ${f.sma200.toFixed(2)}`), pass: (f) => compareNum(f.sma150, '>', f.sma200) },
      { key: 'sma200Rising1M', label: '200-DMA rising (1 month)', expected: '200-DMA today > 200-DMA 21 sessions ago', actual: (f) => (f.sma200 == null || f.sma200Prev1M == null ? null : `${f.sma200.toFixed(2)} vs ${f.sma200Prev1M.toFixed(2)}`), pass: (f) => compareNum(f.sma200, '>', f.sma200Prev1M) },
      { key: 'priceAbove125Low52', label: 'Close ≥ 1.25 × 52-week low', expected: 'Close ≥ 1.25 × trailing 52-week low', actual: (f) => (f.close == null || f.low52 == null ? null : `${f.close.toFixed(2)} vs ${(1.25 * f.low52).toFixed(2)} (low ${f.low52.toFixed(2)})`), pass: (f) => compareNum(f.close, '>=', f.low52 == null ? null : 1.25 * f.low52) },
      { key: 'priceAbove075High52', label: 'Close ≥ 0.75 × 52-week high', expected: 'Close ≥ 0.75 × trailing 52-week high', actual: (f) => (f.close == null || f.high52 == null ? null : `${f.close.toFixed(2)} vs ${(0.75 * f.high52).toFixed(2)} (high ${f.high52.toFixed(2)})`), pass: (f) => compareNum(f.close, '>=', f.high52 == null ? null : 0.75 * f.high52) },
      { key: 'rsAboveBenchmark6M', label: 'Relative strength versus Nifty 500 (6M)', expected: '6-month stock return > 6-month Nifty 500 return', actual: (f) => (f.return6MPct == null || f.benchmarkReturn6MPct == null ? null : `${f.return6MPct.toFixed(2)}% vs ${f.benchmarkReturn6MPct.toFixed(2)}%`), pass: (f) => compareNum(f.return6MPct, '>', f.benchmarkReturn6MPct) },
    ],
  },
  {
    id: 'oneil-breakout',
    code: 'S2',
    name: 'O’Neil Breakout',
    category: 'swing',
    source: 'William O’Neil — CANSLIM breakout above a base pivot',
    horizon: 'Weeks to months',
    summary: 'A high-volume breakout above the upper end of a 30–50 day price base while the stock is above its 200-DMA.',
    evidence: 'O’Neil’s CANSLIM and IBD research is practitioner evidence built on historical winners; breakout/volume signals have mixed academic support and are prone to false starts in choppy markets.',
    caveat: 'The entry pivot is defined mechanically as the highest high of the prior 50 sessions (the upper bound of the 30–50 day range). Stop loss 7–8% below the pivot and profit-taking after 20–25% are manual risk rules, not pass/fail criteria. A close above the pivot can gap far beyond a sensible entry.',
    manualChecks: ['Check the base structure and prior uptrend', 'Confirm volume is genuine institutional demand', 'Set the 7–8% stop below the pivot and plan 20–25% profit-taking manually', 'Check earnings/news catalysts'],
    dataNotes: 'Breakout pivot = highest high of the 50 sessions before today. Volume ratio uses today’s volume vs the mean of the prior 20 sessions (excluding today). Compliant with close > 200-DMA.',
    rules: ['Close > highest high of prior 50 sessions (upper end of the 30–50 day range)', 'Volume > 1.5 × 20-day average volume (prior 20 sessions)', 'Close > 200-DMA', 'Manual risk rules: stop 7–8% below pivot; sell after 20–25% gain'],
    criteria: [
      { key: 'closeAbovePivot50', label: 'Breakout above pivot high', expected: 'Close > highest high of prior 50 sessions', actual: (f) => (f.close == null || f.pivotHigh50Prev == null ? null : `${f.close.toFixed(2)} vs ${f.pivotHigh50Prev.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.pivotHigh50Prev) },
      { key: 'volumeAbove15xAvg20', label: 'Volume surge', expected: 'Volume > 1.5 × 20-day average volume', actual: (f) => (f.volumeRatio20 == null ? null : `${f.volumeRatio20.toFixed(2)}× average`), pass: (f) => compareNum(f.volumeRatio20, '>', 1.5) },
      { key: 'closeAbove200Dma', label: 'Trend filter', expected: 'Close > 200-DMA', actual: (f) => (f.close == null || f.sma200 == null ? null : `${f.close.toFixed(2)} vs ${f.sma200.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.sma200) },
    ],
  },
  {
    id: 'darvas-box-breakout',
    code: 'S3',
    name: 'Darvas Box Breakout',
    category: 'swing',
    source: 'Nicolas Darvas — box breakout',
    horizon: 'Weeks',
    summary: 'A 20-day high breakout on strong volume near the 52-week high.',
    evidence: 'Darvas’s box method is a classic trend-following anecdote from his brokerage experience; modern breakout research shows momentum can persist but also mean-revert sharply.',
    caveat: 'A mechanical 20-session high is not a true Darvas box (which required a multi-week consolidation and a confirmed lid). Stocks making new highs can be extended and risky; stop placement is not evaluated.',
    manualChecks: ['Is the prior 20 days a real consolidation or a straight vertical move?', 'Volume quality and gaps', 'Define stop below the breakout level'],
    dataNotes: 'Uses 20-session prior high excluding today, trailing 52-week high requiring 200 daily bars, and volume > 2× prior 20-session average.',
    rules: ['Close > highest high of prior 20 sessions', 'Close within 10% of 52-week high', 'Volume > 2 × 20-day average volume'],
    criteria: [
      { key: 'closeAbove20DayHigh', label: '20-day high breakout', expected: 'Close > highest high of prior 20 sessions', actual: (f) => (f.close == null || f.pivotHigh20Prev == null ? null : `${f.close.toFixed(2)} vs ${f.pivotHigh20Prev.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.pivotHigh20Prev) },
      { key: 'within10PctHigh52', label: 'Near 52-week high', expected: 'Close within 10% of 52-week high (Close ≥ 0.90 × high)', actual: (f) => (f.close == null || f.high52 == null ? null : `${f.close.toFixed(2)} vs ${(0.9 * f.high52).toFixed(2)} (high ${f.high52.toFixed(2)})`), pass: (f) => compareNum(f.close, '>=', f.high52 == null ? null : 0.9 * f.high52) },
      { key: 'volumeAbove2xAvg20', label: 'Volume confirmation', expected: 'Volume > 2 × 20-day average volume', actual: (f) => (f.volumeRatio20 == null ? null : `${f.volumeRatio20.toFixed(2)}× average`), pass: (f) => compareNum(f.volumeRatio20, '>', 2) },
    ],
  },
  {
    id: 'weinstein-stage2-entry',
    code: 'S4',
    name: 'Weinstein Stage 2 Entry',
    category: 'swing',
    source: 'Stan Weinstein — Stage 2 breakout above the 30-week moving average',
    horizon: 'Months',
    summary: 'A weekly close crossing above a rising 30-week moving average with expanding weekly volume.',
    evidence: 'Weinstein’s stage analysis is built on the idea of four price stages and a 30-week MA; it is practitioner evidence, broadly consistent with academic time-series momentum but not validated for this rule.',
    caveat: 'Weekly bars are aggregated from stored daily bars; the latest week may be partial. The screen requires an actual crossover this week and does not test Stage 1 base length or sector strength.',
    manualChecks: ['Is the 30-week MA flat-to-rising after a real base?', 'Check the latest week is complete (Friday close) before acting', 'Volume at the breakout and sector confirmation'],
    dataNotes: 'Weekly OHLCV is aggregated from daily bars (Monday–Friday IST weeks). 30-week SMA slope = current SMA minus SMA four weeks earlier. Weekly volume compares the latest (possibly partial) week with the mean of the prior 30 weeks.',
    rules: ['Weekly close crosses above the 30-week moving average this week', '30-week moving average is rising over the last four weeks', 'Latest weekly volume > prior 30-week average weekly volume'],
    criteria: [
      {
        key: 'weeklyCrossAbove30Wma',
        label: 'Weekly close crosses above 30-week MA',
        expected: 'Latest weekly close > 30-week MA and previous weekly close ≤ previous week’s 30-week MA',
        actual: (f) => (f.weeklyClose == null || f.weeklySma30 == null || f.weeklyPrevClose == null || f.weeklySma30PrevWeek == null ? null : `${f.weeklyClose} vs ${f.weeklySma30}, prior ${f.weeklyPrevClose} vs ${f.weeklySma30PrevWeek}`),
        pass: (f) => {
          const now = compareNum(f.weeklyClose, '>', f.weeklySma30);
          const prev = compareNum(f.weeklyPrevClose, '<=', f.weeklySma30PrevWeek);
          if (now === false || prev === false) return false;
          if (now === true && prev === true) return true;
          return null;
        },
      },
      {
        key: 'weeklySma30Rising4W',
        label: '30-week MA rising (4 weeks)',
        expected: '30-week MA today > 30-week MA four weeks ago',
        actual: (f) => (f.weeklySma30 == null || f.weeklySma30FourWeeksAgo == null ? null : `${f.weeklySma30} vs ${f.weeklySma30FourWeeksAgo}`),
        pass: (f) => compareNum(f.weeklySma30, '>', f.weeklySma30FourWeeksAgo),
      },
      {
        key: 'weeklyVolumeAbove30WAvg',
        label: 'Weekly volume expansion',
        expected: 'Latest weekly volume > prior 30-week average weekly volume',
        actual: (f) => (f.weeklyVolumeRatio30 == null ? null : `${f.weeklyVolumeRatio30.toFixed(2)}× average`),
        pass: (f) => compareNum(f.weeklyVolumeRatio30, '>', 1),
      },
    ],
  },
  {
    id: 'vcp-contraction',
    code: 'S5',
    name: 'VCP Contraction',
    category: 'swing',
    source: 'Mark Minervini — Volatility Contraction Pattern setup',
    horizon: 'Weeks',
    summary: 'Volatility is contracting, volume is drying up, and price is holding near highs above the 50-DMA.',
    evidence: 'Minervini’s VCP is a practitioner pattern backed by his contest record and case studies, not a controlled academic study. ATR contraction is a quantitative proxy for the visual pattern.',
    caveat: 'ATR(14) today being below ATR 20 sessions ago is only a single contraction check; real VCP analysis counts successive tighter pullbacks and requires judgment. Low volume before a breakout can also mean loss of interest.',
    manualChecks: ['Count the successive price contractions', 'Look for volume dry-up and a tight pivot area', 'Wait for a volume breakout before entry'],
    dataNotes: 'ATR(14) uses Wilder’s true range and Wilder smoothing; contraction compares the latest ATR with ATR 20 sessions earlier (needs 35+ daily bars). 50-day average volume uses prior 50 sessions excluding today.',
    rules: ['ATR(14) < ATR(14) 20 sessions ago', 'Close > 50-DMA', 'Close within 15% of 52-week high', 'Volume < 50-day average volume (prior 50 sessions)'],
    criteria: [
      { key: 'atrContracting20d', label: 'ATR(14) contraction', expected: 'ATR(14) today < ATR(14) 20 sessions ago', actual: (f) => (f.atr14 == null || f.atr14Prev20 == null ? null : `${f.atr14.toFixed(2)} vs ${f.atr14Prev20.toFixed(2)}${f.atr14ChangePct == null ? '' : ` (${f.atr14ChangePct.toFixed(1)}%)`}`), pass: (f) => compareNum(f.atr14, '<', f.atr14Prev20) },
      { key: 'closeAbove50Dma', label: 'Close above 50-DMA', expected: 'Close > 50-DMA', actual: (f) => (f.close == null || f.sma50 == null ? null : `${f.close.toFixed(2)} vs ${f.sma50.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.sma50) },
      { key: 'within15PctHigh52', label: 'Near 52-week high', expected: 'Close within 15% of 52-week high (Close ≥ 0.85 × high)', actual: (f) => (f.close == null || f.high52 == null ? null : `${f.close.toFixed(2)} vs ${(0.85 * f.high52).toFixed(2)} (high ${f.high52.toFixed(2)})`), pass: (f) => compareNum(f.close, '>=', f.high52 == null ? null : 0.85 * f.high52) },
      { key: 'volumeBelowAvg50', label: 'Volume dry-up', expected: 'Volume < 50-day average volume (prior 50 sessions)', actual: (f) => (f.volume == null || f.volumeAvg50Prev == null ? null : `${f.volume} vs avg ${Math.round(f.volumeAvg50Prev)}`), pass: (f) => compareNum(f.volume, '<', f.volumeAvg50Prev) },
    ],
  },
  {
    id: 'rsi2-pullback',
    code: 'S6',
    name: 'RSI(2) Pullback',
    category: 'swing',
    source: 'Larry Connors — short-term mean reversion in an uptrend',
    horizon: 'Days to weeks',
    summary: 'A sharp two-day oversold dip inside a longer-term uptrend above the 50- and 200-DMA.',
    evidence: 'Connors’s RSI(2) mean-reversion results are self-published backtests. Academic short-term reversal evidence exists, but edge has decayed and is sensitive to costs, slippage and execution.',
    caveat: 'Mean-reversion can become catching a falling knife: the only trend filters are price above the 50- and 200-DMA. This is a short-horizon strategy with no stop or exit rule evaluated.',
    manualChecks: ['Why did the stock drop? Check for company-specific news', 'Define exit (e.g. RSI recovery or time stop) and stop-loss manually', 'Watch market regime and liquidity'],
    dataNotes: 'RSI(2) is Wilder’s RSI with a 2-period lookback, seeded from the first two price changes and smoothed thereafter (not a simple 2-day average). Requires sufficient bars for the moving averages and RSI.',
    rules: ['Close > 200-DMA', 'RSI(2) < 10 (Wilder)', 'Close > 50-DMA'],
    criteria: [
      { key: 'closeAbove200Dma', label: 'Long-term uptrend', expected: 'Close > 200-DMA', actual: (f) => (f.close == null || f.sma200 == null ? null : `${f.close.toFixed(2)} vs ${f.sma200.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.sma200) },
      { key: 'rsi2Below10', label: 'Short-term oversold', expected: 'RSI(2) < 10', actual: actualValue('rsi2'), pass: (f) => compareNum(f.rsi2, '<', 10) },
      { key: 'closeAbove50Dma', label: 'Close above 50-DMA', expected: 'Close > 50-DMA', actual: (f) => (f.close == null || f.sma50 == null ? null : `${f.close.toFixed(2)} vs ${f.sma50.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.sma50) },
    ],
  },
  {
    id: 'relative-strength-leaders',
    code: 'S7',
    name: 'Relative Strength Leaders',
    category: 'swing',
    source: 'Momentum leadership — outperforming the index near highs',
    horizon: 'Weeks to months',
    summary: 'Stocks in a long-term uptrend that are beating the Nifty 500 and trading within 5% of their 52-week high.',
    evidence: 'Jegadeesh & Titman (1993) documented 3–12 month momentum; Moskowitz, Ooi & Pedersen (2012) find time-series momentum across asset classes. Momentum crashes during sharp regime reversals are a major risk.',
    caveat: 'RS is a raw 6-month price return versus the Nifty 500 price index; it ignores dividends, volatility and risk-adjusted performance. “Near high” stocks can be crowded and vulnerable to sharp reversals.',
    manualChecks: ['Check whether leadership is from a one-off event', 'Sector and market trend', 'Liquidity and crowding'],
    dataNotes: 'RS = stock 6-month price return minus Nifty 500 (^CRSLDX) 6-month price return; if the benchmark history is unavailable the criterion is unknown. 52-week high requires 200 daily bars.',
    rules: ['Close > 200-DMA', '6-month return > Nifty 500 6-month return', 'Close within 5% of 52-week high (Close ≥ 0.95 × high)'],
    criteria: [
      { key: 'closeAbove200Dma', label: 'Long-term uptrend', expected: 'Close > 200-DMA', actual: (f) => (f.close == null || f.sma200 == null ? null : `${f.close.toFixed(2)} vs ${f.sma200.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.sma200) },
      { key: 'rsAboveBenchmark6M', label: 'Relative strength versus Nifty 500 (6M)', expected: '6-month stock return > 6-month Nifty 500 return', actual: (f) => (f.return6MPct == null || f.benchmarkReturn6MPct == null ? null : `${f.return6MPct.toFixed(2)}% vs ${f.benchmarkReturn6MPct.toFixed(2)}%`), pass: (f) => compareNum(f.return6MPct, '>', f.benchmarkReturn6MPct) },
      { key: 'within5PctHigh52', label: 'Near 52-week high', expected: 'Close within 5% of 52-week high (Close ≥ 0.95 × high)', actual: (f) => (f.close == null || f.high52 == null ? null : `${f.close.toFixed(2)} vs ${(0.95 * f.high52).toFixed(2)} (high ${f.high52.toFixed(2)})`), pass: (f) => compareNum(f.close, '>=', f.high52 == null ? null : 0.95 * f.high52) },
    ],
  },
  {
    id: 'volume-surge-delivery',
    code: 'S8',
    name: 'Volume Surge with Delivery Confirmation',
    category: 'swing',
    source: 'Volume expansion with strong close, subject to delivery confirmation',
    horizon: 'Days to weeks',
    summary: 'An unusually large volume day closing strong near the day’s high; delivery confirmation must be checked manually.',
    evidence: 'Volume-price analysis is a long-standing practitioner tradition (Wyckoff, O’Neil), but volume spikes have mixed predictive evidence and can mark either accumulation or distribution.',
    caveat: 'NSE delivery percentage is not available from the current OHLCV cache. The scanner can only verify the technical criteria; a match is labelled “delivery confirmation pending manual check” and must not be treated as fully confirmed.',
    manualChecks: ['Delivery confirmation pending manual check on NSE', 'Check bulk/block deals and news for the volume spike', 'Distinguish accumulation from distribution'],
    dataNotes: 'Volume ratio uses today’s volume vs prior 20-session average. Top-of-range close = (close − low) ÷ (high − low) ≥ 0.75. Delivery data is not currently stored.',
    rules: ['Volume > 3 × 20-day average volume', 'Close > open', 'Close in top 25% of day’s range (delivery confirmation pending manual check)'],
    criteria: [
      { key: 'volumeAbove3xAvg20', label: 'Volume surge', expected: 'Volume > 3 × 20-day average volume', actual: (f) => (f.volumeRatio20 == null ? null : `${f.volumeRatio20.toFixed(2)}× average`), pass: (f) => compareNum(f.volumeRatio20, '>', 3) },
      { key: 'closeAboveOpen', label: 'Bullish close', expected: 'Close > open', actual: (f) => (f.close == null || f.dayOpen == null ? null : `${f.close.toFixed(2)} vs open ${f.dayOpen.toFixed(2)}`), pass: (f) => compareNum(f.close, '>', f.dayOpen) },
      {
        key: 'closeInTopQuarter',
        label: 'Close in top 25% of day’s range',
        expected: '(Close − low) ÷ (high − low) ≥ 0.75',
        actual: (f) => {
          if (f.close == null || f.dayHigh == null || f.dayLow == null || f.dayHigh <= f.dayLow) return null;
          return `${(((f.close - f.dayLow) / (f.dayHigh - f.dayLow)) * 100).toFixed(1)}% of range`;
        },
        pass: (f) => {
          if (f.close == null || f.dayHigh == null || f.dayLow == null || f.dayHigh <= f.dayLow) return null;
          return (f.close - f.dayLow) / (f.dayHigh - f.dayLow) >= 0.75;
        },
      },
    ],
  },
  {
    id: 'cup-handle',
    code: 'S9',
    name: 'Cup & Handle',
    category: 'swing',
    source: 'William O’Neil — Cup with Handle base (CANSLIM / IBD)',
    horizon: 'Weeks to months',
    summary: 'A U-shaped cup of 12–35% over at least 7 weeks that recovers near its old high, then forms a shallow handle — the classic base to watch for a potential breakout above the handle high.',
    evidence: 'O’Neil’s cup with handle is a practitioner chart pattern from CANSLIM/IBD case studies; it is a discretionary shape and has limited peer-reviewed validation as a mechanical rule.',
    caveat: 'The cup and handle are detected mechanically from stored daily bars: a cup high before the last 10 sessions, a cup low afterward, and the last 5–10 sessions as the handle. A valid shape can still fail. The entry trigger — a close above the handle high on volume well above average — is not required for a match; it is shown as a note and must be confirmed manually.',
    manualChecks: ['Judge the shape visually: smooth U-shaped cup, not a V-shaped or jagged decline', 'Wait for a close above the handle high on strongly above-average volume as the entry trigger', 'Check the prior uptrend, base count and upcoming earnings'],
    dataNotes: 'Needs at least 70 stored daily bars. Cup high = highest high before the last 10 sessions (up to ~325 sessions back). Cup low = lowest low after the cup high. Handle = last 5–10 sessions after the cup low; handle depth = (handle high − handle low) ÷ handle high. Breakout note = close above the prior handle high (excluding today) on ≥1.4× the prior 20-session average volume. Stored history is capped at 300 sessions.',
    rules: [
      'Cup depth 12%–35%',
      'Cup decline lasts at least 35 sessions (~7 weeks)',
      'Close recovers at least 60% of the cup decline',
      'Close within 10% of the cup high',
      'Handle lasts 5–10 sessions, is ≤10% deep and stays below the cup high',
    ],
    criteria: [
      {
        key: 'cupDepth12to35',
        label: 'Cup depth 12%–35%',
        expected: 'Cup depth between 12% and 35%',
        actual: (f) => (f.cupDepthPct == null ? null : `${f.cupDepthPct.toFixed(2)}% (high ${f.cupHigh.toFixed(2)}, low ${f.cupLow.toFixed(2)})`),
        pass: (f) => {
          if (!isNumber(f.cupDepthPct)) return null;
          return f.cupDepthPct >= 12 && f.cupDepthPct <= 35;
        },
      },
      {
        key: 'cupLengthAtLeast7Weeks',
        label: 'Cup length ≥ 7 weeks',
        expected: 'Cup high to cup low ≥ 35 sessions (~7 weeks)',
        actual: (f) => (f.cupDeclineSessions == null ? null : `${f.cupDeclineSessions} sessions`),
        pass: (f) => compareNum(f.cupDeclineSessions, '>=', 35),
      },
      {
        key: 'recoveryAbove60Pct',
        label: 'Recovery ≥ 60% of cup',
        expected: 'Close recovers ≥ 60% of the cup decline',
        actual: (f) => (f.cupRecoveryPct == null ? null : `${f.cupRecoveryPct.toFixed(2)}%`),
        pass: (f) => compareNum(f.cupRecoveryPct, '>=', 60),
      },
      {
        key: 'within10PctCupHigh',
        label: 'Close within 10% of cup high',
        expected: 'Close ≥ 0.90 × cup high',
        actual: (f) => (f.close == null || f.cupHigh == null ? null : `${f.close.toFixed(2)} vs ${(0.9 * f.cupHigh).toFixed(2)} (cup high ${f.cupHigh.toFixed(2)})`),
        pass: (f) => compareNum(f.close, '>=', f.cupHigh == null ? null : 0.9 * f.cupHigh),
      },
      {
        key: 'handleLength5to10',
        label: 'Handle length 5–10 sessions',
        expected: 'Handle spans 5 to 10 sessions after the cup low',
        actual: (f) => (f.handleLength == null ? null : `${f.handleLength} sessions`),
        pass: (f) => {
          if (!isNumber(f.handleLength)) return null;
          return f.handleLength >= 5 && f.handleLength <= 10;
        },
      },
      {
        key: 'handleDepthAtMost10Pct',
        label: 'Handle depth ≤ 10%',
        expected: 'Handle depth ≤ 10%',
        actual: (f) => {
          if (f.handleDepthPct == null) return null;
          return `${f.handleDepthPct.toFixed(2)}% over ${f.handleLength} sessions${f.cupBreakout === true ? '; breakout above prior handle high on ≥1.4× volume' : ''}`;
        },
        pass: (f) => compareNum(f.handleDepthPct, '<=', 10),
      },
      {
        key: 'handleBelowCupHigh',
        label: 'Handle below cup high',
        expected: 'Handle high < cup high',
        actual: (f) => (f.handleHigh == null || f.cupHigh == null ? null : `${f.handleHigh.toFixed(2)} vs cup high ${f.cupHigh.toFixed(2)}`),
        pass: (f) => compareNum(f.handleHigh, '<', f.cupHigh),
      },
    ],
  },
];

const DEFINITIONS_BY_ID = Object.fromEntries(DEFINITIONS.map(d => [d.id, d]));

const DATA_DISCLAIMER =
  'Research and educational tool only — not investment advice. Scanner matches are mechanical screens on cached public data and can be incomplete, delayed, or wrong; verify against primary filings before acting.';

module.exports = {
  DEFINITIONS,
  DEFINITIONS_BY_ID,
  DATA_DISCLAIMER,
  MAGIC_EXCLUDED_SECTORS,
  _test: { compareNum },
};
