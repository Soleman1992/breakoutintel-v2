'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseScreenerHtml } = require('../src/services/screenerParser');
const {
  buildFundamentalFacts,
  computePiotroski,
  _helpers,
} = require('../src/engines/fundamentalFacts');

function table(labels, rows) {
  return {
    periods: labels.map(label => ({ label, date: null })),
    rows,
  };
}

function parsed(overrides = {}) {
  return {
    metrics: {},
    ranges: {},
    quarters: table([], {}),
    profitLoss: table([], {}),
    balanceSheet: table([], {}),
    cashFlow: table([], {}),
    ratios: table([], {}),
    shareholding: { quarterly: table([], {}), yearly: table([], {}) },
    industryPe: null,
    ...overrides,
  };
}

function assertClose(actual, expected, eps = 1e-9) {
  assert.equal(typeof actual, 'number', `expected a number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} to be within ${eps} of ${expected}`);
}

function fixtureFacts(symbol, yahoo = {}) {
  const html = fs.readFileSync(path.join(__dirname, 'fixtures', `screener-${symbol}.html`), 'utf8');
  const p = parseScreenerHtml(html, symbol);
  return { parsed: p, facts: buildFundamentalFacts(p, yahoo) };
}

describe('buildFundamentalFacts — empty input', () => {
  test('returns nulls and null composites without throwing', () => {
    const facts = buildFundamentalFacts(parsed(), {});
    for (const key of [
      'marketCapCr', 'currentPrice', 'pe', 'bookValue', 'priceToBook', 'dividendYieldPct',
      'pegRatio', 'earningsYieldPct', 'enterpriseValueCr', 'salesGrowth10Pct', 'profitGrowth10Pct',
      'opmPct', 'avgOpm5YPct', 'avgRoce10YPct', 'returnOnAssetsPct', 'debtToEquity',
      'interestCoverage', 'currentRatio', 'fcf3YCr', 'fcf5YCr', 'cfoLastYearCr',
      'industryPe', 'latestQSalesGrowthYoyPct', 'latestQProfitGrowthYoyPct',
      'promoterHoldingPct', 'fiiHoldingPct', 'diiHoldingPct', 'promoterChangeQoQPct',
      'promoterChange3YPct', 'fiiChangeQoQPct', 'diiChangeQoQPct', 'pledgedPct',
      'piotroski', 'piotroskiMeets8', 'latestFiscalYear', 'latestBalanceSheet',
    ]) {
      assert.equal(facts[key], null, key);
    }
  });
});

describe('buildFundamentalFacts — formulas', () => {
  const fullParsed = parsed({
    metrics: {
      marketCapCr: 5000,
      currentPrice: 300,
      high52: 360,
      low52: 180,
      pe: 30,
      bookValue: 100,
      dividendYieldPct: 1.2,
      rocePct: 22,
      roePct: 24,
    },
    ranges: {
      'compounded sales growth': { y10: 14, y5: 16, y3: 12 },
      'compounded profit growth': { y10: 18, y5: 20, y3: 15 },
    },
    industryPe: 25,
    profitLoss: table(['Mar 2022', 'Mar 2023', 'Mar 2024', 'Mar 2025', 'Mar 2026', 'TTM'], {
      'Sales': [700, 800, 900, 1000, 1100, 1150],
      'Net Profit': [50, 60, 70, 80, 90, 95],
      'Profit before tax': [70, 80, 90, 100, 120, 130],
      'Interest': [5, 6, 7, 8, 10, 11],
      'OPM %': [18, 19, 20, 21, 22, 23],
    }),
    balanceSheet: table(['Mar 2025', 'Mar 2026', 'Sep 2026'], {
      'Equity Capital': [100, 100, 100],
      'Reserves': [400, 450, 470],
      'Borrowings': [120, 110, 100],
      'Total Assets': [800, 900, 950],
    }),
    cashFlow: table(['Mar 2022', 'Mar 2023', 'Mar 2024', 'Mar 2025', 'Mar 2026'], {
      'Cash from Operating Activity': [5, 15, 25, 35, 45],
      'Free Cash Flow': [10, 20, 30, 40, 50],
    }),
    ratios: table(
      ['Mar 2017', 'Mar 2018', 'Mar 2019', 'Mar 2020', 'Mar 2021', 'Mar 2022', 'Mar 2023', 'Mar 2024', 'Mar 2025', 'Mar 2026'],
      { 'ROCE %': [11, 12, 13, 14, 15, 16, 17, 18, 19, 20] }
    ),
    quarters: table(['Mar 2025', 'Jun 2025', 'Sep 2025', 'Dec 2025', 'Mar 2026', 'Jun 2026'], {
      'Sales': [100, 110, 120, 130, 140, 143],
      'Net Profit': [10, 10, 10, 10, 10, 12],
    }),
    shareholding: {
      quarterly: table(['Jun 2026', 'Sep 2026'], {
        'Promoters': [50.0, 50.5],
        'FIIs': [20, 21],
        'DIIs': [10, 11],
      }),
      yearly: table(['Mar 2022', 'Mar 2023', 'Mar 2024', 'Mar 2025', 'Mar 2026'], {
        'Promoters': [55, 54, 53, 51, 50.5],
      }),
    },
  });
  const facts = buildFundamentalFacts(fullParsed, { currentRatio: 1.8, enterpriseValueCr: 47000 });

  test('valuation ratios use only reported inputs and Yahoo enrichment', () => {
    assert.equal(facts.marketCapCr, 5000);
    assert.equal(facts.currentPrice, 300);
    assert.equal(facts.high52, 360);
    assert.equal(facts.low52, 180);
    assert.equal(facts.pe, 30);
    assert.equal(facts.bookValue, 100);
    assertClose(facts.priceToBook, 3);
    assertClose(facts.priceVs52wHighPct, (300 / 360) * 100);
    assertClose(facts.pegRatio, 30 / 15);
    assert.equal(facts.enterpriseValueCr, 47000);
    assert.equal(facts.currentRatio, 1.8);
    assert.equal(facts.industryPe, 25);
  });

  test('growth uses the compounded range when present', () => {
    assert.equal(facts.salesGrowth10Pct, 14);
    assert.equal(facts.salesGrowth5Pct, 16);
    assert.equal(facts.salesGrowth3Pct, 12);
    assert.equal(facts.profitGrowth10Pct, 18);
    assert.equal(facts.profitGrowth5Pct, 20);
    assert.equal(facts.profitGrowth3Pct, 15);
  });

  test('profitability, leverage and coverage formulas match hand calculations', () => {
    assert.equal(facts.opmPct, 22);
    assertClose(facts.avgOpm5YPct, (18 + 19 + 20 + 21 + 22) / 5);
    assertClose(facts.avgRoce10YPct, 15.5);
    assertClose(facts.returnOnAssetsPct, (90 / 900) * 100);
    assertClose(facts.debtToEquity, 100 / (100 + 470));
    assertClose(facts.interestCoverage, (120 + 10) / 10);
    assert.equal(facts.latestFiscalYear, 'Mar 2026');
    assert.equal(facts.latestBalanceSheet, 'Sep 2026');
  });

  test('earnings yield uses TTM EBIT over Yahoo enterprise value', () => {
    assertClose(facts.earningsYieldPct, ((130 + 11) / 47000) * 100);
  });

  test('free cash flow sums only complete windows and uses latest-year CFO', () => {
    assert.equal(facts.fcf3YCr, 120);
    assert.equal(facts.fcf5YCr, 150);
    assert.equal(facts.cfoLastYearCr, 45);
  });

  test('quarterly YoY growth compares the latest quarter with the same quarter a year earlier', () => {
    assertClose(facts.latestQSalesGrowthYoyPct, 30);
    assertClose(facts.latestQProfitGrowthYoyPct, 20);
  });

  test('shareholding values and changes are derived from the latest columns', () => {
    assert.equal(facts.promoterHoldingPct, 50.5);
    assert.equal(facts.fiiHoldingPct, 21);
    assert.equal(facts.diiHoldingPct, 11);
    assertClose(facts.promoterChangeQoQPct, 0.5);
    assertClose(facts.promoterChange3YPct, -3.5);
    assertClose(facts.fiiChangeQoQPct, 1);
    assertClose(facts.diiChangeQoQPct, 1);
    assert.equal(facts.pledgedPct, null);
  });

  test('Piotroski observes eight signals, keeps current-ratio trend unknown and only asserts >=8 when guaranteed', () => {
    const p = facts.piotroski;
    assert.equal(p.period, 'Mar 2026');
    assert.equal(p.priorPeriod, 'Mar 2025');
    assert.equal(p.knownScore, 5);
    assert.equal(p.failed, 3);
    assert.equal(p.unknown, 1);
    assert.equal(p.score, null);
    assert.equal(p.meetsAtLeast8, false);
    const byKey = Object.fromEntries(p.components.map(c => [c.key, c.value]));
    assert.deepEqual(byKey, {
      positiveRoa: true,
      positiveCfo: true,
      roaImproved: false,
      accruals: false,
      leverageFell: true,
      currentRatioImproved: null,
      noDilution: true,
      marginImproved: true,
      turnoverImproved: false,
    });
    assert.equal(facts.piotroskiMeets8, false);
  });

  test('current ratio is unknown when Yahoo did not supply it', () => {
    const f = buildFundamentalFacts(fullParsed, {});
    assert.equal(f.currentRatio, null);
    assert.equal(f.earningsYieldPct, null);
  });
});

describe('buildFundamentalFacts — fallbacks and edge cases', () => {
  test('growth falls back to CAGR over annual rows when compressed ranges are absent', () => {
    const p = parsed({
      profitLoss: table(['Mar 2022', 'Mar 2023', 'Mar 2024', 'Mar 2025'], {
        'Sales': [100, 110, 121, 133.1],
        'Net Profit': [10, 11, 12.1, 13.31],
      }),
    });
    const f = buildFundamentalFacts(p, {});
    assertClose(f.salesGrowth3Pct, 10);
    assertClose(f.profitGrowth3Pct, 10);
    assert.equal(f.salesGrowth5Pct, null);
    assert.equal(f.salesGrowth10Pct, null);
  });

  test('CAGR is null when the base or latest value is non-positive', () => {
    const p = parsed({
      profitLoss: table(['Mar 2022', 'Mar 2023', 'Mar 2024', 'Mar 2025'], {
        'Sales': [-10, 5, 10, 20],
        'Net Profit': [10, 5, 0, 0],
      }),
    });
    const f = buildFundamentalFacts(p, {});
    assert.equal(f.salesGrowth3Pct, null);
    assert.equal(f.profitGrowth3Pct, null);
  });

  test('FCF sums return null when any value in the window is missing', () => {
    const p = parsed({
      cashFlow: table(['Mar 2022', 'Mar 2023', 'Mar 2024', 'Mar 2025', 'Mar 2026'], {
        'Free Cash Flow': [10, 20, 30, null, 50],
      }),
    });
    const f = buildFundamentalFacts(p, {});
    assert.equal(f.fcf3YCr, null);
    assert.equal(f.fcf5YCr, null);
  });

  test('FCF 3Y cannot be computed from fewer than three years', () => {
    const p = parsed({
      cashFlow: table(['Mar 2025', 'Mar 2025'], { 'Free Cash Flow': [10, 20] }),
    });
    const f = buildFundamentalFacts(p, {});
    assert.equal(f.fcf3YCr, null);
    assert.equal(f.fcf5YCr, null);
  });

  test('interest coverage is Infinity only when interest is zero and EBIT is positive', () => {
    const base = {
      profitLoss: table(['Mar 2025', 'Mar 2026'], {
        'Profit before tax': [100, 100],
        'Interest': [10, 0],
        'Sales': [100, 110],
        'Net Profit': [10, 12],
        'OPM %': [10, 10],
      }),
      balanceSheet: table(['Mar 2025', 'Mar 2026'], {
        'Total Assets': [100, 100],
        'Equity Capital': [10, 10],
        'Reserves': [10, 10],
        'Borrowings': [5, 5],
      }),
    };
    assert.equal(buildFundamentalFacts(parsed(base), {}).interestCoverage, Infinity);

    const negative = {
      ...base,
      profitLoss: table(['Mar 2025', 'Mar 2026'], {
        'Profit before tax': [100, -50],
        'Interest': [10, 0],
      }),
    };
    assert.equal(buildFundamentalFacts(parsed(negative), {}).interestCoverage, null);

    const missing = {
      ...base,
      profitLoss: table(['Mar 2025', 'Mar 2026'], {
        'Profit before tax': [100, null],
        'Interest': [10, 0],
      }),
    };
    assert.equal(buildFundamentalFacts(parsed(missing), {}).interestCoverage, null);
  });

  test('earnings yield falls back to latest fiscal-year EBIT when TTM is absent', () => {
    const p = parsed({
      profitLoss: table(['Mar 2025', 'Mar 2026'], {
        'Sales': [1000, 1100],
        'Profit before tax': [100, 120],
        'Interest': [10, 10],
      }),
    });
    const f = buildFundamentalFacts(p, { enterpriseValueCr: 2600 });
    assertClose(f.earningsYieldPct, 5);
    assert.equal(buildFundamentalFacts(p, {}).earningsYieldPct, null);
  });

  test('promoter holding falls back to yearly shareholding when quarterly promoter row is absent', () => {
    const p = parsed({
      shareholding: {
        quarterly: table(['Jun 2026', 'Sep 2026'], { 'FIIs': [21, 22] }),
        yearly: table(['Mar 2023', 'Mar 2024', 'Mar 2025', 'Mar 2026'], { 'Promoters': [55, 53, 51, 49] }),
      },
    });
    const f = buildFundamentalFacts(p, {});
    assert.equal(f.promoterHoldingPct, 49);
    assert.equal(f.promoterChangeQoQPct, null);
    assert.equal(f.promoterChange3YPct, -6);
    assert.equal(f.fiiHoldingPct, 22);
  });

  test('Piotroski is null when fewer than two annual P&L columns exist', () => {
    const p = parsed({
      profitLoss: table(['Mar 2026', 'TTM'], { 'Sales': [100, 110] }),
    });
    assert.equal(computePiotroski(p), null);
    assert.equal(buildFundamentalFacts(p, {}).piotroskiMeets8, null);
  });

  test('Piotroski requires at least eight guaranteed passes and never guesses the unknown signal', () => {
    function piotroskiCase({ netProfit1, borrowings1 }) {
      const p = parsed({
        profitLoss: table(['Mar 2025', 'Mar 2026'], {
          'Sales': [1000, 1500],
          'Net Profit': [100, netProfit1],
          'OPM %': [20, 25],
          'Profit before tax': [100, 250],
        }),
        balanceSheet: table(['Mar 2025', 'Mar 2026'], {
          'Total Assets': [1000, 1000],
          'Equity Capital': [100, 100],
          'Reserves': [100, 100],
          'Borrowings': [300, borrowings1],
        }),
        cashFlow: table(['Mar 2025', 'Mar 2026'], {
          'Cash from Operating Activity': [50, 300],
        }),
      });
      return computePiotroski(p);
    }

    const guaranteed = piotroskiCase({ netProfit1: 200, borrowings1: 200 });
    assert.equal(guaranteed.unknown, 1);
    assert.equal(guaranteed.failed, 0);
    assert.equal(guaranteed.knownScore, 8);
    assert.equal(guaranteed.meetsAtLeast8, true);
    assert.equal(guaranteed.score, null);
    assert.equal(guaranteed.components.find(c => c.key === 'currentRatioImproved').value, null);

    const borderline = piotroskiCase({ netProfit1: 80, borrowings1: 200 });
    assert.equal(borderline.knownScore, 7);
    assert.equal(borderline.failed, 1);
    assert.equal(borderline.unknown, 1);
    assert.equal(borderline.meetsAtLeast8, null);
    assert.equal(borderline.score, null);

    const failed = piotroskiCase({ netProfit1: 80, borrowings1: 320 });
    assert.equal(failed.knownScore, 6);
    assert.equal(failed.failed, 2);
    assert.equal(failed.unknown, 1);
    assert.equal(failed.meetsAtLeast8, false);
    assert.equal(failed.score, null);
  });
});

describe('buildFundamentalFacts — fixture evidence', () => {
  test('TCS fixture produces expected facts and tri-state Piotroski', () => {
    const { facts, parsed: p } = fixtureFacts('TCS', { currentRatio: 1.5, enterpriseValueCr: 500000 });
    assert.equal(p.name, 'Tata Consultancy Services Ltd');
    assert.equal(facts.marketCapCr, 926990);
    assert.equal(facts.pe, 17);
    assertClose(facts.pegRatio, 17 / 8);
    assertClose(facts.returnOnAssetsPct, (49454 / 181167) * 100);
    assertClose(facts.debtToEquity, 11808 / (362 + 118624));
    assertClose(facts.interestCoverage, (65487 + 1227) / 1227);
    assertClose(facts.earningsYieldPct, ((69022 + 1328) / 500000) * 100);
    assert.equal(facts.currentRatio, 1.5);
    assert.equal(facts.avgOpm5YPct, 26.8);
    assert.equal(facts.avgRoce10YPct, 53.1);
    assert.equal(facts.fcf3YCr, 134695);
    assert.equal(facts.fcf5YCr, 210582);
    assert.equal(facts.cfoLastYearCr, 52094);
    assert.equal(facts.promoterHoldingPct, 71.77);
    assert.equal(facts.fiiHoldingPct, 9.01);
    assert.equal(facts.diiHoldingPct, 13.57);
    assert.equal(facts.promoterChangeQoQPct, 0);
    assertClose(facts.promoterChange3YPct, -0.53, 1e-9);
    assert.equal(facts.pledgedPct, null);
    assertClose(facts.latestQSalesGrowthYoyPct, 11.229653946108604, 1e-9);
    assertClose(facts.latestQProfitGrowthYoyPct, 14.86274833072294, 1e-9);
    assert.equal(facts.latestFiscalYear, 'Mar 2026');
    assert.equal(facts.latestBalanceSheet, 'Sep 2026');
    assert.equal(facts.piotroski.knownScore, 5);
    assert.equal(facts.piotroski.failed, 3);
    assert.equal(facts.piotroski.unknown, 1);
    assert.equal(facts.piotroski.score, null);
    assert.equal(facts.piotroskiMeets8, false);
  });

  test('TCS without Yahoo enrichment keeps EV-based and current-ratio facts null', () => {
    const { facts } = fixtureFacts('TCS', {});
    assert.equal(facts.currentRatio, null);
    assert.equal(facts.enterpriseValueCr, null);
    assert.equal(facts.earningsYieldPct, null);
    assert.equal(facts.pegRatio, 2.125);
  });

  test('HDFCBANK fixture honestly reports bank-format gaps', () => {
    const { facts } = fixtureFacts('HDFCBANK', { currentRatio: 1.1, enterpriseValueCr: 300000 });
    assert.equal(facts.marketCapCr, 1356738);
    assert.equal(facts.pe, 16.9);
    assertClose(facts.pegRatio, 16.9 / 18);
    assert.equal(facts.opmPct, null);
    assert.equal(facts.avgOpm5YPct, null);
    assert.equal(facts.avgRoce10YPct, null);
    assertClose(facts.returnOnAssetsPct, (79219 / 4907701) * 100);
    assertClose(facts.debtToEquity, 594144 / (1542 + 601927));
    assertClose(facts.interestCoverage, (102141 + 185491) / 185491);
    assert.equal(facts.fcf3YCr, 248293);
    assert.equal(facts.fcf5YCr, 251507);
    assert.equal(facts.cfoLastYearCr, 113506);
    assert.equal(facts.promoterHoldingPct, 0);
    assert.equal(facts.fiiHoldingPct, 39.39);
    assert.equal(facts.diiHoldingPct, 43.44);
    assert.equal(facts.promoterChangeQoQPct, null);
    assertClose(facts.promoterChange3YPct, -25.59, 1e-9);
    assert.equal(facts.piotroski.knownScore, 4);
    assert.equal(facts.piotroski.failed, 3);
    assert.equal(facts.piotroski.unknown, 2);
    assert.equal(facts.piotroskiMeets8, false);
  });
});

describe('fundamentalFacts helpers', () => {
  test('sumLastN and averageLastN refuse incomplete windows', () => {
    assert.equal(_helpers.sumLastN([1, 2, 3], 2), 5);
    assert.equal(_helpers.sumLastN([1, null, 3], 2), null);
    assert.equal(_helpers.sumLastN([1, 2], 3), null);
    assert.equal(_helpers.averageLastN([10, 20, 30], 3), 20);
    assert.equal(_helpers.averageLastN([10, 20], 3), null);
  });

  test('cagrFromAnnual is null for missing or non-positive endpoints', () => {
    assertClose(_helpers.cagrFromAnnual([100, 110, 121], 2), 10);
    assert.equal(_helpers.cagrFromAnnual([100, 110], 2), null);
    assert.equal(_helpers.cagrFromAnnual([0, 110, 121], 2), null);
    assert.equal(_helpers.cagrFromAnnual([100, 110, -121], 2), null);
  });
});
