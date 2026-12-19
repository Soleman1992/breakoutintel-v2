'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const ScannerDirectoryService = require('../src/services/scannerDirectoryService');
const { STOCK_CHECK_CATALOG, REGIME_CHECK_CATALOG } = require('../src/engines/swingFramework');

const NOW = Date.parse('2026-12-16T00:00:00Z');
const DAY = 24 * 3600 * 1000;
const START = Date.UTC(2025, 0, 1);

function risingBars(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + 0.5 * i;
    const last = i === n - 1;
    out.push({
      t: START + i * DAY,
      o: last ? 249.5 : c - 0.5,
      h: last ? 252.5 : c + 1,
      l: last ? 249 : c - 1,
      c: last ? 252 : c,
      v: last ? 4000 : 1000,
    });
  }
  return out;
}

function benchmarkBars(n) {
  return Array.from({ length: n }, (_, i) => {
    const c = 100 + 0.1 * i;
    return { t: START + i * DAY, o: c, h: c + 0.5, l: c - 0.5, c, v: 1000 };
  });
}

describe('ScannerDirectoryService swing framework tick marks', () => {
  test('withFramework attaches regime ticks, catalog metadata and per-match theory checks', async () => {
    const universe = [{ sym: 'STOCK.NS', name: 'Stock', sector: 'IT', industry: 'Software', cap: 'Mid' }];
    const barCalls = [];
    const barStore = {
      async getDailyMany(symbols, limit) {
        barCalls.push([symbols, limit]);
        return new Map([['STOCK', risingBars(300)]]);
      },
    };
    const market = { async _fetchYahooOHLCV() { return benchmarkBars(300); } };
    const fundCalls = [];
    const fundamentals = {
      async getCachedMany(symbols) {
        fundCalls.push(symbols);
        return new Map([['STOCK', {
          facts: { profitGrowth3Pct: 30, salesGrowth3Pct: 25, roePct: 22, debtToEquity: 0.3, pegRatio: 0.8, earningsYieldPct: 7, rocePct: 25, marketCapCr: 3000 },
          fetchedAt: '2026-12-15T00:00:00.000Z',
        }]]);
      },
      factsFromRow(row) {
        return { facts: row.facts, fetchedAt: row.fetchedAt, ageHours: 2, stale: false, name: null, yahoo: {} };
      },
    };
    const svc = new ScannerDirectoryService({ db: {}, universe, barStore, market, fundamentals, now: () => NOW });

    const r = await svc.runScanner('oneil-breakout', { withFramework: true });
    assert.ok(r.framework);
    assert.equal(r.framework.regime.length, REGIME_CHECK_CATALOG.length);
    assert.equal(r.framework.regimeCatalog.length, REGIME_CHECK_CATALOG.length);
    assert.equal(r.framework.stockCatalog.length, STOCK_CHECK_CATALOG.length);
    assert.match(r.framework.note, /Not used/);
    assert.equal(r.framework.breadth.symbols, 1);
    assert.deepEqual(barCalls, [[['STOCK'], 300], [['STOCK'], 400]]);
    assert.deepEqual(fundCalls, [['STOCK']]);

    assert.equal(r.matches.length, 1);
    const m = r.matches[0];
    assert.ok(m.framework);
    assert.equal(m.framework.checks.length, STOCK_CHECK_CATALOG.length);
    const byId = Object.fromEntries(m.framework.checks.map(c => [c.id, c]));
    assert.equal(byId.tsmom.status, 'pass');
    assert.equal(byId.high52proximity.status, 'pass');
    assert.equal(byId.lynchPeg.status, 'pass');
    assert.equal(byId.fnoBuildUp.status, 'na');
    assert.equal(m.framework.summary.pass + m.framework.summary.fail + m.framework.summary.na, STOCK_CHECK_CATALOG.length);
  });

  test('without the flag no framework payload or extra bar reads are produced', async () => {
    const universe = [{ sym: 'STOCK.NS', name: 'Stock', sector: 'IT', industry: 'Software', cap: 'Mid' }];
    const barCalls = [];
    const barStore = {
      async getDailyMany(symbols, limit) {
        barCalls.push([symbols, limit]);
        return new Map([['STOCK', risingBars(300)]]);
      },
    };
    const market = { async _fetchYahooOHLCV() { return benchmarkBars(300); } };
    const svc = new ScannerDirectoryService({ db: {}, universe, barStore, market, now: () => NOW });

    const r = await svc.runScanner('oneil-breakout');
    assert.equal(r.framework, null);
    assert.equal(r.matches[0].framework, undefined);
    assert.deepEqual(barCalls, [[['STOCK'], 300]]);
  });
});
