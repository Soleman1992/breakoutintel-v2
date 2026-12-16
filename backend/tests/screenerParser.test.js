'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  parseScreenerHtml,
  toNumber,
  clean,
} = require('../src/services/screenerParser');

function fixture(name) {
  return fs.readFileSync(path.join(__dirname, 'fixtures', `screener-${name}.html`), 'utf8');
}

function valueFor(table, row, label) {
  const idx = table.periods.findIndex(p => p.label === label);
  assert.ok(idx >= 0, `missing period ${label}`);
  const vals = table.rows[row];
  assert.ok(vals, `missing row ${row}`);
  return vals[idx];
}

describe('screenerParser helpers', () => {
  test('clean normalizes non-breaking spaces and whitespace', () => {
    assert.equal(clean('  Tata\u00a0 Consultancy   Services  '), 'Tata Consultancy Services');
    assert.equal(clean(null), '');
  });

  test('toNumber accepts Indian comma format, currency signs, percentages and parentheses', () => {
    assert.equal(toNumber('₹1,234.5'), 1234.5);
    assert.equal(toNumber('1,00,000'), 100000);
    assert.equal(toNumber('12.5%'), 12.5);
    assert.equal(toNumber('(45.6)'), -45.6);
    assert.equal(toNumber('Rs. 900 Cr.'), 900);
    assert.equal(toNumber('+1.25'), 1.25);
  });

  test('toNumber returns null for blank, placeholder and malformed values', () => {
    for (const v of [null, undefined, '', ' ', '-', '--', '—', 'N/A', 'abc12', '12.3.4']) {
      assert.equal(toNumber(v), null, `expected null for ${JSON.stringify(v)}`);
    }
  });
});

describe('parseScreenerHtml — TCS fixture', () => {
  const parsed = parseScreenerHtml(fixture('TCS'), 'tcs');

  test('identifies company metadata and uppercases the symbol', () => {
    assert.equal(parsed.symbol, 'TCS');
    assert.equal(parsed.name, 'Tata Consultancy Services Ltd');
    assert.equal(parsed.consolidated, true);
    assert.equal(parsed.industryPe, 21.9);
  });

  test('parses top ratios with real values (never invents pledge data)', () => {
    assert.deepEqual(parsed.metrics, {
      marketCapCr: 926990,
      currentPrice: 2562,
      high52: 3350,
      low52: 1976,
      pe: 17,
      bookValue: 329,
      dividendYieldPct: 2.5,
      rocePct: 63,
      roePct: 51.8,
      faceValue: 1,
    });
    assert.equal(parsed.metrics.pledgedPct, undefined);
  });

  test('parses compounded growth ranges', () => {
    assert.equal(parsed.ranges['compounded sales growth'].y10, 9);
    assert.equal(parsed.ranges['compounded sales growth'].y5, 10);
    assert.equal(parsed.ranges['compounded sales growth'].y3, 6);
    assert.equal(parsed.ranges['compounded sales growth'].ttm, 10);
    assert.equal(parsed.ranges['compounded profit growth'].y10, 8);
    assert.equal(parsed.ranges['compounded profit growth'].y3, 8);
    assert.equal(parsed.ranges['return on equity'].lastYear, 52);
    assert.equal(parsed.ranges['stock price cagr'].y5, -6);
  });

  test('parses annual P&L including the TTM column', () => {
    const pl = parsed.profitLoss;
    assert.equal(pl.periods.at(-1).label, 'TTM');
    assert.ok(pl.periods.some(p => p.label === 'Mar 2026'));
    assert.equal(valueFor(pl, 'Sales', 'Mar 2026'), 267021);
    assert.equal(valueFor(pl, 'Sales', 'TTM'), 283248);
    assert.equal(valueFor(pl, 'Interest', 'Mar 2026'), 1227);
    assert.equal(valueFor(pl, 'Profit before tax', 'Mar 2026'), 65487);
    assert.equal(valueFor(pl, 'Net Profit', 'TTM'), 51858);
    assert.equal(valueFor(pl, 'OPM %', 'Mar 2026'), 27);
  });

  test('parses quarterly results and aligns the latest quarter', () => {
    const q = parsed.quarters;
    assert.equal(q.periods.length, 13);
    assert.equal(q.periods.at(-1).label, 'Sep 2026');
    assert.equal(q.rows.Sales.at(-1), 73188);
    assert.equal(q.rows['Net Profit'].at(-1), 13934);
  });

  test('keeps interim balance-sheet columns distinct from fiscal-year-end', () => {
    const bs = parsed.balanceSheet;
    assert.ok(bs.periods.some(p => p.label === 'Sep 2026'));
    assert.equal(valueFor(bs, 'Borrowings', 'Mar 2026'), 11283);
    assert.equal(valueFor(bs, 'Borrowings', 'Sep 2026'), 11808);
    assert.equal(valueFor(bs, 'Equity Capital', 'Sep 2026'), 362);
    assert.equal(valueFor(bs, 'Reserves', 'Sep 2026'), 118624);
    assert.equal(valueFor(bs, 'Total Assets', 'Mar 2026'), 181167);
  });

  test('parses annual cash-flow rows and ratios', () => {
    assert.equal(parsed.cashFlow.periods.at(-1).label, 'Mar 2026');
    assert.equal(valueFor(parsed.cashFlow, 'Free Cash Flow', 'Mar 2026'), 48013);
    assert.equal(valueFor(parsed.cashFlow, 'Cash from Operating Activity', 'Mar 2026'), 52094);
    assert.equal(valueFor(parsed.ratios, 'ROCE %', 'Mar 2026'), 63);
  });

  test('parses quarterly and yearly shareholding tables', () => {
    const q = parsed.shareholding.quarterly;
    const y = parsed.shareholding.yearly;
    assert.equal(q.periods.at(-1).label, 'Sep 2026');
    assert.equal(q.rows.Promoters.at(-1), 71.77);
    assert.equal(q.rows.FIIs.at(-1), 9.01);
    assert.equal(q.rows.DIIs.at(-1), 13.57);
    assert.equal(y.periods.at(-1).label, 'Sep 2026');
    assert.equal(y.rows.Promoters.at(-1), 71.77);
    assert.equal(y.rows.FIIs.at(-1), 9.01);
  });
});

describe('parseScreenerHtml — HDFCBANK fixture', () => {
  const parsed = parseScreenerHtml(fixture('HDFCBANK'), 'HDFCBANK');

  test('identifies company metadata and bank-specific metrics', () => {
    assert.equal(parsed.symbol, 'HDFCBANK');
    assert.equal(parsed.name, 'HDFC Bank Ltd');
    assert.equal(parsed.consolidated, true);
    assert.equal(parsed.industryPe, 15.7);
    assert.equal(parsed.metrics.marketCapCr, 1356738);
    assert.equal(parsed.metrics.currentPrice, 879);
    assert.equal(parsed.metrics.pe, 16.9);
    assert.equal(parsed.metrics.rocePct, 7.02);
    assert.equal(parsed.metrics.roePct, 13.6);
  });

  test('preserves bank-specific row labels without remapping them into manufacturing rows', () => {
    assert.ok(parsed.profitLoss.rows.Revenue);
    assert.equal(parsed.profitLoss.rows.Sales, undefined);
    assert.ok(parsed.balanceSheet.rows.Borrowing);
    assert.equal(parsed.balanceSheet.rows.Borrowings, undefined);
    assert.equal(valueFor(parsed.profitLoss, 'Revenue', 'Mar 2026'), 348615);
    assert.equal(valueFor(parsed.profitLoss, 'Interest', 'Mar 2026'), 185491);
    assert.equal(valueFor(parsed.balanceSheet, 'Borrowing', 'Sep 2026'), 594144);
  });

  test('parses promoter exit data honestly (zero in latest yearly column, no quarterly promoter row)', () => {
    const q = parsed.shareholding.quarterly;
    const y = parsed.shareholding.yearly;
    assert.equal(q.rows.Promoters, undefined);
    assert.equal(q.rows.FIIs.at(-1), 39.39);
    assert.equal(q.rows.DIIs.at(-1), 43.44);
    assert.equal(y.rows.Promoters.at(-1), 0);
  });

  test('parses bank growth ranges', () => {
    assert.equal(parsed.ranges['compounded sales growth'].y10, 19);
    assert.equal(parsed.ranges['compounded sales growth'].y5, 22);
    assert.equal(parsed.ranges['compounded profit growth'].y3, 18);
    assert.equal(parsed.ranges['return on equity'].y3, 15);
  });
});

describe('parseScreenerHtml — error handling', () => {
  test('throws a typed error on empty input', () => {
    assert.throws(() => parseScreenerHtml('', 'TCS'), (e) => e.code === 'PARSER_EMPTY');
    assert.throws(() => parseScreenerHtml(null, 'TCS'), (e) => e.code === 'PARSER_EMPTY');
  });

  test('detects a Screener rate-limit page', () => {
    const html = '<html><body>Too many requests. Please try again later.</body></html>';
    assert.throws(() => parseScreenerHtml(html, 'TCS'), (e) => e.code === 'RATE_LIMITED');
  });

  test('rejects a page that is not a Screener company page', () => {
    assert.throws(() => parseScreenerHtml('<html><body>Not a page</body></html>', 'TCS'),
      (e) => e.code === 'PAGE_UNRECOGNIZED');
  });

  test('accepts a minimal page with top-ratios but no tables, leaving missing sections empty', () => {
    const parsed = parseScreenerHtml('<html><body><ul id="top-ratios"></ul></body></html>', 'abc');
    assert.equal(parsed.symbol, 'ABC');
    assert.equal(parsed.name, null);
    assert.equal(parsed.consolidated, false);
    assert.deepEqual(parsed.metrics, {});
    assert.deepEqual(parsed.profitLoss.periods, []);
    assert.equal(parsed.shareholding.quarterly.rows.Promoters, undefined);
  });
});
