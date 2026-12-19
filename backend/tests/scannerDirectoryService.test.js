'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const ScannerDirectoryService = require('../src/services/scannerDirectoryService');

const NOW = Date.parse('2026-12-16T00:00:00Z');
const DAY = 24 * 3600 * 1000;
const START = Date.UTC(2025, 0, 1);
const TTL_MS = 168 * 3600 * 1000;

function makeUniverse() {
  return [
    { sym: 'TCS.NS', name: 'TCS', sector: 'IT', industry: 'IT Services', cap: 'Large' },
    { sym: 'HDFCBANK.NS', name: 'HDFC Bank', sector: 'Banking', industry: 'Bank', cap: 'Large' },
    { sym: 'SMALL.NS', name: 'Small Co', sector: 'Industrials', industry: 'Capital Goods', cap: 'Small' },
    { sym: 'POWER.NS', name: 'Power Co', sector: 'Power', industry: 'Power', cap: 'Mid' },
    { sym: 'MISSING.NS', name: 'Missing Co', sector: 'FMCG', industry: 'Food', cap: 'Mid' },
  ];
}

function makeFundamentals(records) {
  const calls = { getCachedMany: [] };
  return {
    calls,
    ttlMs: () => TTL_MS,
    async getCachedMany(symbols) {
      calls.getCachedMany.push([...symbols]);
      const out = new Map();
      for (const s of symbols) if (records.has(s)) out.set(s, records.get(s));
      return out;
    },
    factsFromRow(row) {
      return {
        facts: row.facts || {},
        fetchedAt: row.fetchedAt || null,
        ageHours: row.ageHours ?? 1,
        stale: row.stale === true,
        name: row.name || null,
        yahoo: {},
      };
    },
    async cacheStats() { return { available: true, symbols: 4, fresh: 3, stale: 1 }; },
    syncStatus() { return { isSyncing: false, throttleMs: 4500, ttlHours: 168, lastSync: null }; },
  };
}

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

function cupHandleBars(opts = {}) {
  const out = [];
  const push = (c, h, l, v = 1000) => {
    const i = out.length;
    out.push({ t: START + i * DAY, o: c, h, l, c, v });
  };
  for (let i = 0; i < 20; i++) push(99, 99.5, 98.5);
  push(99, 100, 98.5);
  for (let i = 21; i < 56; i++) {
    const frac = (i - 20) / 35;
    const c = 99 - frac * 19;
    push(c, c + 0.5, c - 0.5);
  }
  for (let i = 56; i < 70; i++) {
    const c = 85 + ((i - 56) / 13) * 11;
    push(c, Math.min(98, c + 0.5), c - 0.5);
  }
  for (let i = 70; i < 80; i++) push(94, 95, 92, 1000);
  if (opts.breakout) push(97, 97.5, 94.8, 4000);
  return out;
}

describe('ScannerDirectoryService fundamentals scanners', () => {
  test('qglp-core classifies matched/not_matched/insufficient honestly and reports coverage and gaps', async () => {
    const records = new Map([
      ['TCS', {
        facts: { rocePct: 25, profitGrowth5Pct: 20, salesGrowth5Pct: 16, debtToEquity: 0.2, marketCapCr: 1000 },
        fetchedAt: '2026-12-15T20:00:00.000Z', ageHours: 4, stale: false,
      }],
      ['SMALL', {
        facts: { rocePct: 25, profitGrowth5Pct: 20, salesGrowth5Pct: 16, debtToEquity: 1.2, marketCapCr: 1000 },
        fetchedAt: '2026-12-14T00:00:00.000Z', ageHours: 48, stale: true,
      }],
      ['POWER', { facts: {}, fetchedAt: '2026-12-15T00:00:00.000Z', ageHours: 24, stale: false }],
      ['HDFCBANK', { facts: {}, fetchedAt: '2026-12-14T00:00:00.000Z', ageHours: 48, stale: true }],
    ]);
    const fundamentals = makeFundamentals(records);
    const svc = new ScannerDirectoryService({
      db: {}, universe: makeUniverse(), fundamentals, now: () => NOW,
    });

    const r = await svc.runScanner('qglp-core');
    assert.deepEqual(fundamentals.calls.getCachedMany, [['TCS', 'HDFCBANK', 'SMALL', 'POWER', 'MISSING']]);
    assert.equal(r.scanner.id, 'qglp-core');
    assert.equal('criteria' in r.scanner, false);
    assert.equal(r.generatedAt, new Date(NOW).toISOString());
    assert.equal(r.durationMs, 0);
    assert.match(r.disclaimer, /not investment advice/i);

    assert.deepEqual(r.universe, {
      total: 5, evaluated: 5, matched: 1, notMatched: 1, insufficient: 3, excluded: 0,
    });
    assert.equal(r.matches.length, 1);
    assert.equal(r.matches[0].symbol, 'TCS');
    assert.equal(r.matches[0].yahooSymbol, 'TCS.NS');
    assert.equal(r.matches[0].name, 'TCS');
    assert.equal(r.matches[0].sector, 'IT');
    assert.equal(r.matches[0].passCount, 5);
    assert.equal(r.matches[0].totalCount, 5);
    assert.equal(r.matches[0].fundamentalFetchedAt, '2026-12-15T20:00:00.000Z');
    assert.equal(r.matches[0].fundamentalStale, false);
    assert.equal(r.matches[0].fundamentalAgeHours, 4);

    assert.equal(r.insufficientSamples.total, 3);
    assert.equal(r.insufficientSamples.shown, 3);
    assert.equal(r.insufficientSamples.truncated, false);
    assert.deepEqual(r.insufficientSamples.items.map(x => x.symbol), ['HDFCBANK', 'POWER', 'MISSING']);
    for (const item of r.insufficientSamples.items) {
      assert.equal(item.failCount, 0);
      assert.equal(item.missingCount, 5);
      assert.equal(item.missingInputs.length, 5);
    }

    assert.equal(r.dataGaps.length, 5);
    for (const gap of r.dataGaps) {
      assert.equal(gap.missingSymbols, 3);
      assert.equal(gap.shareOfEvaluatedPct, 60);
      assert.match(gap.criterion, /^[A-Z]/);
    }

    assert.equal(r.coverage.databaseConfigured, true);
    assert.equal(r.coverage.cachedSymbols, 4);
    assert.equal(r.coverage.freshSymbols, 2);
    assert.equal(r.coverage.staleSymbols, 2);
    assert.equal(r.coverage.missingSymbols, 1);
    assert.equal(r.coverage.latestFetchedAt, '2026-12-15T20:00:00.000Z');
    assert.equal(r.coverage.ttlHours, 168);
  });

  test('magic-formula excludes five sectors before counting and reports them separately', async () => {
    const pass = { rocePct: 30, earningsYieldPct: 12, marketCapCr: 1000 };
    const records = new Map([
      ['TCS', { facts: pass, fetchedAt: '2026-12-15T00:00:00.000Z', stale: false }],
      ['HDFCBANK', { facts: pass, fetchedAt: '2026-12-15T00:00:00.000Z', stale: false }],
      ['SMALL', { facts: { ...pass }, fetchedAt: '2026-12-14T00:00:00.000Z', stale: true }],
      ['POWER', { facts: pass, fetchedAt: '2026-12-15T00:00:00.000Z', stale: false }],
    ]);
    const svc = new ScannerDirectoryService({
      db: {}, universe: makeUniverse(), fundamentals: makeFundamentals(records), now: () => NOW,
    });

    const r = await svc.runScanner('magic-formula');
    assert.deepEqual(r.universe, {
      total: 5, evaluated: 3, matched: 2, notMatched: 0, insufficient: 1, excluded: 2,
    });
    assert.deepEqual(r.matches.map(m => m.symbol), ['TCS', 'SMALL']);
    assert.equal(r.excluded.count, 2);
    assert.deepEqual(r.excluded.sectors, ['Banking', 'NBFC', 'Housing Finance', 'Insurance', 'Power']);
    assert.deepEqual(r.excluded.symbols, ['HDFCBANK', 'POWER']);
    assert.deepEqual(r.insufficientSamples.items.map(i => i.symbol), ['MISSING']);
    assert.equal(r.insufficientSamples.total, 1);
    for (const gap of r.dataGaps) {
      assert.equal(gap.missingSymbols, 1);
      assert.equal(gap.shareOfEvaluatedPct, 33.3);
    }
    assert.equal(r.coverage.cachedSymbols, 2);
    assert.equal(r.coverage.freshSymbols, 1);
    assert.equal(r.coverage.staleSymbols, 1);
    assert.equal(r.coverage.missingSymbols, 1);
  });

  test('runSummaries returns compact summaries for all 29 without criteria payloads', async () => {
    const universe = makeUniverse().slice(0, 3);
    const fundamentals = {
      ttlMs: () => TTL_MS,
      async getCachedMany() {
        return new Map([['TCS', {
          facts: { rocePct: 25, profitGrowth5Pct: 20, salesGrowth5Pct: 16, debtToEquity: 0.2, marketCapCr: 1000 },
          fetchedAt: '2026-12-15T00:00:00.000Z', stale: false,
        }]]);
      },
      factsFromRow(row) {
        return { facts: row.facts, fetchedAt: row.fetchedAt, stale: row.stale === true, ageHours: 24 };
      },
    };
    const barStore = { async getDailyMany() { return new Map([['TCS', risingBars(300)]]); } };
    const market = { async _fetchYahooOHLCV() { return benchmarkBars(300); } };
    const svc = new ScannerDirectoryService({
      db: {}, universe, fundamentals, barStore, market, now: () => NOW,
    });

    const summary = await svc.runSummaries();
    assert.equal(summary.generatedAt, new Date(NOW).toISOString());
    assert.equal(summary.universeTotal, 3);
    assert.equal(summary.definitions.length, 29);
    assert.match(summary.disclaimer, /not investment advice/i);
    for (const s of summary.definitions) {
      assert.equal(typeof s.id, 'string');
      assert.equal(typeof s.name, 'string');
      assert.ok(s.category === 'fundamental' || s.category === 'swing');
      assert.equal('criteria' in s, false);
      assert.equal('matches' in s, false);
      assert.equal(typeof s.universe.total, 'number');
      assert.equal(typeof s.coverage.source, 'string');
      assert.ok(Array.isArray(s.topDataGaps));
      assert.ok(s.topDataGaps.length <= 3);
    }
    const qglp = summary.definitions.find(s => s.id === 'qglp-core');
    assert.equal(qglp.universe.matched, 1);
    assert.equal(qglp.universe.insufficient, 2);
    assert.ok(qglp.topDataGaps.length >= 1);
    const oneil = summary.definitions.find(s => s.id === 'oneil-breakout');
    assert.equal(oneil.universe.matched, 1);
    assert.equal(oneil.universe.insufficient, 2);
    assert.equal(oneil.coverage.benchmarkAvailable, true);
  });

  test('fundamental context is cached across runs, refreshed on force and cleared on invalidation', async () => {
    const records = new Map([
      ['TCS', {
        facts: { rocePct: 25, profitGrowth5Pct: 20, salesGrowth5Pct: 16, debtToEquity: 0.2, marketCapCr: 1000 },
        fetchedAt: '2026-12-15T20:00:00.000Z', ageHours: 4, stale: false,
      }],
    ]);
    const fundamentals = makeFundamentals(records);
    const barStore = { async getDailyMany() { return new Map(); } };
    const svc = new ScannerDirectoryService({
      db: {}, universe: makeUniverse(), fundamentals, barStore, now: () => NOW,
    });

    await svc.runScanner('qglp-core');
    await svc.runScanner('magic-formula');
    assert.equal(fundamentals.calls.getCachedMany.length, 1);

    await svc.runScanner('qglp-core', { refresh: true });
    assert.equal(fundamentals.calls.getCachedMany.length, 2);

    svc.invalidateFundamentalCache();
    await svc.runScanner('qglp-core');
    assert.equal(fundamentals.calls.getCachedMany.length, 3);
  });

  test('caps insufficient samples at 50 while reporting the full count and 100% gap shares', async () => {
    const universe = Array.from({ length: 60 }, (_, i) => ({
      sym: `S${i}.NS`, name: `Stock ${i}`, sector: 'IT', industry: 'Software', cap: 'Small',
    }));
    const svc = new ScannerDirectoryService({
      db: null, universe, fundamentals: null, now: () => NOW,
    });
    const r = await svc.runScanner('qglp-core');
    assert.equal(r.universe.total, 60);
    assert.equal(r.universe.evaluated, 60);
    assert.equal(r.universe.insufficient, 60);
    assert.equal(r.insufficientSamples.total, 60);
    assert.equal(r.insufficientSamples.shown, 50);
    assert.equal(r.insufficientSamples.items.length, 50);
    assert.equal(r.insufficientSamples.truncated, true);
    for (const gap of r.dataGaps) {
      assert.equal(gap.missingSymbols, 60);
      assert.equal(gap.shareOfEvaluatedPct, 100);
    }
    assert.equal(r.coverage.databaseConfigured, false);
    assert.equal(r.coverage.cachedSymbols, 0);
  });
});

describe('ScannerDirectoryService swing scanners', () => {
  test('oneil-breakout evaluates stored bars, labels price date, caches context and refreshes on request', async () => {
    const universe = [
      { sym: 'STOCK.NS', name: 'Stock', sector: 'IT', industry: 'Software', cap: 'Mid' },
      { sym: 'NOBARS.NS', name: 'No Bars', sector: 'IT', industry: 'Software', cap: 'Mid' },
    ];
    let barCalls = 0;
    const barCallsArgs = [];
    const barStore = {
      async getDailyMany(symbols, limit) {
        barCalls++;
        barCallsArgs.push([symbols, limit]);
        return new Map([['STOCK', risingBars(300)]]);
      },
    };
    const marketCalls = [];
    const market = {
      async _fetchYahooOHLCV(symbol, interval, range) {
        marketCalls.push([symbol, interval, range]);
        return benchmarkBars(300);
      },
    };
    const svc = new ScannerDirectoryService({
      db: {}, universe, barStore, market, now: () => NOW,
    });

    const r = await svc.runScanner('oneil-breakout');
    assert.deepEqual(barCallsArgs, [[['STOCK', 'NOBARS'], 300]]);
    assert.deepEqual(marketCalls, [['^CRSLDX', '1d', '1y']]);
    assert.deepEqual(r.universe, {
      total: 2, evaluated: 2, matched: 1, notMatched: 0, insufficient: 1, excluded: 0,
    });
    assert.equal(r.matches.length, 1);
    const m = r.matches[0];
    assert.equal(m.symbol, 'STOCK');
    assert.equal(m.yahooSymbol, 'STOCK.NS');
    assert.equal(m.priceAsOf, new Date(START + 299 * DAY).toISOString().slice(0, 10));
    assert.equal(m.passCount, 3);
    assert.equal(m.totalCount, 3);
    assert.equal(r.coverage.source, 'symbol_bars daily OHLCV + Yahoo ^CRSLDX benchmark');
    assert.equal(r.coverage.symbolsWithBars, 1);
    assert.equal(r.coverage.symbolsWithSma200, 1);
    assert.equal(r.coverage.missingBars, 1);
    assert.equal(r.coverage.latestBarDate, m.priceAsOf);
    assert.equal(r.coverage.benchmarkAvailable, true);
    assert.ok(r.coverage.benchmarkReturn6MPct > 16 && r.coverage.benchmarkReturn6MPct < 17);
    assert.equal(r.insufficientSamples.items[0].symbol, 'NOBARS');

    const second = await svc.runScanner('darvas-box-breakout');
    assert.equal(second.matches[0].symbol, 'STOCK');
    assert.equal(barCalls, 1);
    assert.equal(marketCalls.length, 1);

    await svc.runScanner('darvas-box-breakout', { refresh: true });
    assert.equal(barCalls, 2);
    assert.equal(marketCalls.length, 2);
  });

  test('missing benchmark history leaves relative strength unknown rather than failed', async () => {
    const universe = [
      { sym: 'STOCK.NS', name: 'Stock', sector: 'IT', industry: 'Software', cap: 'Mid' },
      { sym: 'NOBARS.NS', name: 'No Bars', sector: 'IT', industry: 'Software', cap: 'Mid' },
    ];
    const barStore = { async getDailyMany() { return new Map([['STOCK', risingBars(300)]]); } };
    const market = { async _fetchYahooOHLCV() { throw new Error('Yahoo unavailable'); } };
    const svc = new ScannerDirectoryService({
      db: {}, universe, barStore, market, now: () => NOW,
    });

    const r = await svc.runScanner('relative-strength-leaders');
    assert.deepEqual(r.universe, {
      total: 2, evaluated: 2, matched: 0, notMatched: 0, insufficient: 2, excluded: 0,
    });
    const rsGap = r.dataGaps.find(g => g.criterion === 'Relative strength versus Nifty 500 (6M)');
    assert.ok(rsGap);
    assert.equal(rsGap.missingSymbols, 2);
    assert.equal(rsGap.shareOfEvaluatedPct, 100);
    const stockSample = r.insufficientSamples.items.find(i => i.symbol === 'STOCK');
    assert.deepEqual(stockSample.missingInputs, ['Relative strength versus Nifty 500 (6M)']);
    assert.equal(r.coverage.benchmarkAvailable, false);
    assert.equal(r.coverage.benchmarkReturn6MPct, null);
    assert.equal(r.coverage.symbolsWithSma200, 1);
  });

  test('cup-handle evaluates stored bars and matches a valid cup with a shallow handle', async () => {
    const universe = [
      { sym: 'CUP.NS', name: 'Cup Co', sector: 'IT', industry: 'Software', cap: 'Mid' },
      { sym: 'NOBARS.NS', name: 'No Bars', sector: 'IT', industry: 'Software', cap: 'Mid' },
    ];
    const barCalls = [];
    const barStore = {
      async getDailyMany(symbols, limit) {
        barCalls.push([symbols, limit]);
        return new Map([['CUP', cupHandleBars()]]);
      },
    };
    const market = { async _fetchYahooOHLCV() { return benchmarkBars(300); } };
    const svc = new ScannerDirectoryService({ db: {}, universe, barStore, market, now: () => NOW });

    const r = await svc.runScanner('cup-handle');
    assert.deepEqual(barCalls, [[['CUP', 'NOBARS'], 300]]);
    assert.equal(r.scanner.code, 'S9');
    assert.equal(r.scanner.name, 'Cup & Handle');
    assert.equal(r.universe.matched, 1);
    assert.equal(r.universe.insufficient, 1);
    assert.equal(r.matches.length, 1);
    const m = r.matches[0];
    assert.equal(m.symbol, 'CUP');
    assert.equal(m.passCount, 7);
    assert.equal(m.totalCount, 7);
    for (const c of m.criteria) assert.equal(c.status, 'pass', c.key);
    assert.match(m.criteria.find(c => c.key === 'cupDepth12to35').actual, /20\.50%/);
    assert.equal(m.metrics.cupDepthPct, 20.5);
    assert.equal(typeof m.metrics.handleDepthPct, 'number');
    assert.equal(r.coverage.symbolsWithBars, 1);
  });

  test('cup-handle notes a breakout above the prior handle high on strong volume', async () => {
    const universe = [{ sym: 'CUP.NS', name: 'Cup Co', sector: 'IT', industry: 'Software', cap: 'Mid' }];
    const barStore = {
      async getDailyMany() { return new Map([['CUP', cupHandleBars({ breakout: true })]]); },
    };
    const market = { async _fetchYahooOHLCV() { return benchmarkBars(300); } };
    const svc = new ScannerDirectoryService({ db: {}, universe, barStore, market, now: () => NOW });

    const r = await svc.runScanner('cup-handle');
    assert.equal(r.universe.matched, 1);
    const handle = r.matches[0].criteria.find(c => c.key === 'handleDepthAtMost10Pct');
    assert.equal(handle.status, 'pass');
    assert.match(handle.actual, /breakout above prior handle high on ≥1\.4× volume/);
  });

  test('a failing bar store or benchmark fetch degrades to empty context without throwing', async () => {
    const universe = [{ sym: 'STOCK.NS', name: 'Stock', sector: 'IT', industry: 'Software', cap: 'Mid' }];
    const barStore = { async getDailyMany() { throw new Error('symbol_bars missing'); } };
    const market = { async _fetchYahooOHLCV() { throw new Error('benchmark down'); } };
    const svc = new ScannerDirectoryService({ db: {}, universe, barStore, market, now: () => NOW });
    const r = await svc.runScanner('weinstein-stage2-entry');
    assert.equal(r.universe.insufficient, 1);
    assert.equal(r.matches.length, 0);
    assert.equal(r.coverage.symbolsWithBars, 0);
    assert.equal(r.coverage.benchmarkAvailable, false);
  });
});

describe('ScannerDirectoryService directory and edge cases', () => {
  test('runScanner returns null for an unknown id', async () => {
    const svc = new ScannerDirectoryService({ now: () => NOW });
    assert.equal(await svc.runScanner('does-not-exist'), null);
    assert.equal(svc.getDefinition('does-not-exist'), null);
    assert.equal(svc.getDefinition('oneil-breakout').id, 'oneil-breakout');
    assert.equal(svc.getDefinition(''), null);
  });

  test('listDirectory exposes definitions without criteria plus cache, bar and sync status', async () => {
    const fundamentals = {
      async cacheStats() {
        return { available: true, symbols: 4, fresh: 3, stale: 1, latestFetchedAt: '2026-12-15T00:00:00.000Z', ttlHours: 168 };
      },
      syncStatus() { return { isSyncing: false, throttleMs: 4500, ttlHours: 168, lastSync: { attempted: 2 } }; },
    };
    const barStore = { async freshness() { return { ok: true, latest: '2026-12-15', symbols: 4, bars: 1200 }; } };
    const svc = new ScannerDirectoryService({
      db: {}, universe: makeUniverse(), fundamentals, barStore, now: () => NOW,
    });
    const d = await svc.listDirectory();
    assert.equal(d.generatedAt, new Date(NOW).toISOString());
    assert.equal(d.universeTotal, 5);
    assert.equal(d.definitions.length, 29);
    for (const def of d.definitions) {
      assert.equal('criteria' in def, false);
      assert.equal(typeof def.name, 'string');
    }
    assert.equal(d.fundamentalsCache.available, true);
    assert.equal(d.fundamentalsCache.symbols, 4);
    assert.equal(d.fundamentalsCache.missing, 1);
    assert.equal(d.fundamentalsCache.coveragePct, 80);
    assert.deepEqual(d.priceBars, { ok: true, latest: '2026-12-15', symbols: 4, bars: 1200 });
    assert.equal(d.syncStatus.lastSync.attempted, 2);
    assert.match(d.disclaimer, /not investment advice/i);
  });

  test('listDirectory reports failing cache and bar freshness honestly', async () => {
    const fundamentals = {
      async cacheStats() { throw new Error('relation stock_fundamentals does not exist'); },
      syncStatus() { return null; },
    };
    const barStore = { async freshness() { throw new Error('db down'); } };
    const svc = new ScannerDirectoryService({
      db: {}, universe: makeUniverse(), fundamentals, barStore, now: () => NOW,
    });
    const d = await svc.listDirectory();
    assert.equal(d.fundamentalsCache.available, false);
    assert.equal(d.fundamentalsCache.symbols, 0);
    assert.equal(d.fundamentalsCache.missing, 5);
    assert.equal(d.fundamentalsCache.coveragePct, 0);
    assert.match(d.fundamentalsCache.error, /stock_fundamentals/);
    assert.equal(d.priceBars.ok, false);
    assert.match(d.priceBars.error, /db down/);
    assert.equal(d.syncStatus, null);
  });
});

describe('ScannerDirectoryService match enrichment', () => {
  function passFacts(extra = {}) {
    return {
      rocePct: 25, profitGrowth5Pct: 20, salesGrowth5Pct: 16, debtToEquity: 0.2,
      marketCapCr: 1000, ...extra,
    };
  }

  test('fundamental matches attach bar quote, curated metrics and computed cap bucket', async () => {
    const universe = [
      { sym: 'TINY.NS', name: 'Tiny Ltd', sector: 'IT', industry: 'Software' },
      { sym: 'MEGA.NS', name: 'Mega Ltd', sector: 'IT', industry: 'Software' },
    ];
    const records = new Map([
      ['TINY', {
        facts: passFacts({ marketCapCr: 800, currentPrice: 99, pe: 12.5, high52: 120.25, low52: 60.1, promoterHoldingPct: 55.5, roePct: null }),
        fetchedAt: '2026-12-15T20:00:00.000Z', stale: false,
      }],
      ['MEGA', {
        facts: passFacts({ marketCapCr: 25000, currentPrice: 50 }),
        fetchedAt: '2026-12-14T20:00:00.000Z', stale: true,
      }],
    ]);
    const barCalls = [];
    const barStore = {
      async getDailyMany(symbols, limit) {
        barCalls.push([symbols, limit]);
        return new Map([['TINY', [
          { t: Date.UTC(2026, 11, 14), c: 100, h: 101, l: 99, v: 5000 },
          { t: Date.UTC(2026, 11, 15), c: 101.5, h: 102, l: 100, v: 6000 },
        ]]]);
      },
    };
    const svc = new ScannerDirectoryService({
      db: {}, universe, fundamentals: makeFundamentals(records), barStore, now: () => NOW,
    });

    const r = await svc.runScanner('qglp-core');
    assert.deepEqual(barCalls, [[['TINY', 'MEGA'], 2]]);
    const tiny = r.matches.find(m => m.symbol === 'TINY');
    const mega = r.matches.find(m => m.symbol === 'MEGA');

    assert.equal(tiny.cap, 'Micro');
    assert.equal(tiny.marketCapCr, 800);
    assert.deepEqual(tiny.quote, {
      price: 101.5, prevClose: 100, changePct: 1.5, asOf: '2026-12-15', source: 'bar',
    });
    assert.equal(tiny.metrics.rocePct, 25);
    assert.equal(tiny.metrics.pe, 12.5);
    assert.equal(tiny.metrics.high52, 120.25);
    assert.equal(tiny.metrics.low52, 60.1);
    assert.equal(tiny.metrics.promoterHoldingPct, 55.5);
    assert.equal(tiny.metrics.marketCapCr, 800);
    assert.equal('roePct' in tiny.metrics, false);
    assert.equal('salesGrowth10Pct' in tiny.metrics, false);

    assert.equal(mega.cap, 'Large');
    assert.equal(mega.marketCapCr, 25000);
    assert.deepEqual(mega.quote, {
      price: 50, prevClose: null, changePct: null, asOf: '2026-12-14', source: 'screener',
    });
    assert.equal(mega.metrics.marketCapCr, 25000);

    await svc.runScanner('graham-deep-value');
    assert.equal(barCalls.length, 1);
    await svc.runScanner('graham-deep-value', { refresh: true });
    assert.equal(barCalls.length, 2);
  });

  test('bar store failure does not break fundamental matching and falls back to snapshot price', async () => {
    const universe = [{ sym: 'TINY.NS', name: 'Tiny Ltd', sector: 'IT', industry: 'Software', cap: 'Small' }];
    const records = new Map([
      ['TINY', { facts: passFacts({ marketCapCr: 800, currentPrice: 99 }), fetchedAt: '2026-12-15T20:00:00.000Z', stale: false }],
    ]);
    let calls = 0;
    const barStore = { async getDailyMany() { calls++; throw new Error('symbol_bars missing'); } };
    const svc = new ScannerDirectoryService({
      db: {}, universe, fundamentals: makeFundamentals(records), barStore, now: () => NOW,
    });

    const r = await svc.runScanner('qglp-core');
    assert.equal(r.matches.length, 1);
    const m = r.matches[0];
    assert.equal(m.cap, 'Small');
    assert.deepEqual(m.quote, {
      price: 99, prevClose: null, changePct: null, asOf: '2026-12-15', source: 'screener',
    });
    assert.equal(m.metrics.currentPrice, 99);
    assert.equal(calls, 1);
    await svc.runScanner('graham-deep-value');
    assert.equal(calls, 1);
  });

  test('swing matches attach quote and technical metrics from stored bars without extra bar reads', async () => {
    const universe = [
      { sym: 'STOCK.NS', name: 'Stock', sector: 'IT', industry: 'Software', cap: 'Mid' },
      { sym: 'NOBARS.NS', name: 'No Bars', sector: 'IT', industry: 'Software', cap: 'Mid' },
    ];
    const barCalls = [];
    const barStore = {
      async getDailyMany(symbols, limit) {
        barCalls.push([symbols, limit]);
        return new Map([['STOCK', risingBars(300)]]);
      },
    };
    const market = { async _fetchYahooOHLCV() { return benchmarkBars(300); } };
    const svc = new ScannerDirectoryService({
      db: {}, universe, barStore, market, now: () => NOW,
    });

    const r = await svc.runScanner('oneil-breakout');
    assert.deepEqual(barCalls, [[['STOCK', 'NOBARS'], 300]]);
    const m = r.matches[0];
    assert.equal(m.quote.price, 252);
    assert.equal(m.quote.prevClose, 249);
    assert.equal(m.quote.changePct, 1.2);
    assert.equal(m.quote.asOf, m.priceAsOf);
    assert.equal(m.quote.source, 'bar');
    for (const key of ['sma50', 'sma150', 'sma200', 'high52', 'low52', 'return6MPct', 'relativeStrength6MPct', 'volumeRatio20', 'atr14', 'rsi2', 'barsCount']) {
      assert.equal(typeof m.metrics[key], 'number', `metrics.${key} should be numeric`);
    }
    assert.equal(m.metrics.barsCount, 300);
  });
});
