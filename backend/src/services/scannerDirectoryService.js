/**
 * scannerDirectoryService.js — loads facts and evaluates the 28 scanners.
 *
 * Fundamentals scanner reads come from the cached fundamentals table only
 * (no upstream network calls in a request). Swing scanners read stored daily
 * OHLCV via BarStore.getDailyMany and fetch the Nifty 500 benchmark history
 * (^CRSLDX) from Yahoo, cached in memory for a short period.
 */

'use strict';

const { UNIVERSE } = require('./universe');
const {
  DEFINITIONS,
  DEFINITIONS_BY_ID,
  DATA_DISCLAIMER,
} = require('../engines/scannerDirectory');
const { evaluateDefinition } = require('../engines/scannerEvaluator');
const {
  computeSwingFacts,
  normalizeBars,
  trailingReturnPct,
} = require('../engines/swingIndicators');

function envInt(name, fallback, min, max) {
  const n = parseInt(process.env[name], 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function baseSymbol(sym) {
  return String(sym || '').replace(/\.NS$/i, '').toUpperCase();
}

function publicDefinition(def) {
  const { criteria, ...rest } = def;
  return rest;
}

class ScannerDirectoryService {
  constructor(opts = {}) {
    this.db = opts.db || null;
    this.market = opts.market || null;
    this.barStore = opts.barStore || this.market?.barStore || null;
    this.fundamentals = opts.fundamentals || null;
    this.universe = Array.isArray(opts.universe) ? opts.universe : UNIVERSE;
    this.now = opts.now || (() => Date.now());
    this.technicalCacheTtlMs = opts.technicalCacheTtlMs ?? envInt('SCANNER_DIRECTORY_TECH_TTL_MS', 5 * 60 * 1000, 0, 24 * 3600 * 1000);
    this.benchmarkCacheTtlMs = opts.benchmarkCacheTtlMs ?? envInt('SCANNER_DIRECTORY_BENCHMARK_TTL_MS', 15 * 60 * 1000, 0, 24 * 3600 * 1000);
    this._technicalCache = null;
    this._benchmarkCache = null;
  }

  definitions() {
    return DEFINITIONS;
  }

  getDefinition(id) {
    if (!id) return null;
    return DEFINITIONS_BY_ID[String(id)] || null;
  }

  async _loadFundamentalContext() {
    const factsBySymbol = new Map();
    const meta = new Map();
    let records = new Map();
    if (this.fundamentals && typeof this.fundamentals.getCachedMany === 'function') {
      const baseSymbols = [...new Set(this.universe.map(e => baseSymbol(e.sym)).filter(Boolean))];
      try {
        records = await this.fundamentals.getCachedMany(baseSymbols);
      } catch (e) {
        console.warn('[ScannerDirectory] fundamentals cache unavailable:', e.message);
        records = new Map();
      }
      for (const [sym, row] of records) {
        const built = this.fundamentals.factsFromRow(row);
        if (!built) continue;
        factsBySymbol.set(sym, built.facts);
        meta.set(sym, built);
      }
    }
    const ttlMs = typeof this.fundamentals?.ttlMs === 'function'
      ? this.fundamentals.ttlMs()
      : (this.fundamentals?.ttlHours || 168) * 3600 * 1000;
    return {
      factsBySymbol,
      meta,
      recordsCount: records.size,
      ttlMs,
      databaseConfigured: !!this.db,
    };
  }

  async _getBenchmarkBars(force = false) {
    const now = this.now();
    if (!force && this._benchmarkCache && now - this._benchmarkCache.at < this.benchmarkCacheTtlMs) {
      return this._benchmarkCache.bars;
    }
    let bars = [];
    try {
      if (this.market && typeof this.market._fetchYahooOHLCV === 'function') {
        const fetched = await this.market._fetchYahooOHLCV('^CRSLDX', '1d', '1y');
        if (Array.isArray(fetched)) bars = fetched;
      }
    } catch (e) {
      console.warn('[ScannerDirectory] benchmark fetch failed:', e.message);
    }
    this._benchmarkCache = { at: this.now(), bars };
    return bars;
  }

  async _loadTechnicalContext(opts = {}) {
    const force = opts.refresh === true || opts.refreshTechnical === true;
    const now = this.now();
    if (!force && this._technicalCache && now - this._technicalCache.at < this.technicalCacheTtlMs) {
      return this._technicalCache;
    }

    const baseSymbols = [...new Set(this.universe.map(e => baseSymbol(e.sym)).filter(Boolean))];
    let barsMap = new Map();
    if (this.barStore && typeof this.barStore.getDailyMany === 'function') {
      try {
        barsMap = await this.barStore.getDailyMany(baseSymbols, 300);
      } catch (e) {
        console.warn('[ScannerDirectory] bulk bars read failed:', e.message);
        barsMap = new Map();
      }
    }
    const benchmarkBars = await this._getBenchmarkBars(force);
    const benchNorm = normalizeBars(benchmarkBars);
    const benchmarkReturn = benchNorm.length ? trailingReturnPct(benchNorm, 182) : null;

    const factsBySymbol = new Map();
    for (const base of baseSymbols) {
      const bars = barsMap.get(base) || [];
      factsBySymbol.set(base, computeSwingFacts(bars, benchmarkBars));
    }

    const context = {
      at: this.now(),
      factsBySymbol,
      benchmarkBarsCount: benchNorm.length,
      benchmarkReturn6MPct: benchmarkReturn,
      benchmarkAvailable: benchNorm.length > 0,
    };
    this._technicalCache = context;
    return context;
  }

  _coverageFor(def, ctx, contexts, evaluated) {
    if (def.category === 'fundamental') {
      let cached = 0;
      let fresh = 0;
      let stale = 0;
      let latestMs = null;
      for (const entry of this.universe) {
        if (def.excludedSectors && def.excludedSectors.includes(entry.sector)) continue;
        const m = ctx.meta.get(baseSymbol(entry.sym));
        if (!m) continue;
        cached++;
        if (m.stale) stale++; else fresh++;
        if (m.fetchedAt) {
          const t = Date.parse(m.fetchedAt);
          if (Number.isFinite(t) && (latestMs == null || t > latestMs)) latestMs = t;
        }
      }
      return {
        source: 'screener.in cache + Yahoo enrichment',
        databaseConfigured: ctx.databaseConfigured,
        cachedSymbols: cached,
        freshSymbols: fresh,
        staleSymbols: stale,
        missingSymbols: Math.max(0, evaluated - cached),
        latestFetchedAt: latestMs != null ? new Date(latestMs).toISOString() : null,
        ttlHours: Math.round((ctx.ttlMs / 3600000) * 10) / 10,
      };
    }

    const tctx = contexts.technical;
    let withBars = 0;
    let withSma200 = 0;
    let latestBarDate = null;
    for (const entry of this.universe) {
      if (def.excludedSectors && def.excludedSectors.includes(entry.sector)) continue;
      const f = tctx.factsBySymbol.get(baseSymbol(entry.sym));
      if (!f) continue;
      if (f.barsCount > 0) withBars++;
      if (f.sma200 != null) withSma200++;
      if (f.lastBarDate && (!latestBarDate || f.lastBarDate > latestBarDate)) latestBarDate = f.lastBarDate;
    }
    return {
      source: 'symbol_bars daily OHLCV + Yahoo ^CRSLDX benchmark',
      symbolsWithBars: withBars,
      symbolsWithSma200: withSma200,
      missingBars: Math.max(0, evaluated - withBars),
      latestBarDate,
      benchmarkAvailable: tctx.benchmarkAvailable,
      benchmarkReturn6MPct: tctx.benchmarkReturn6MPct,
      groupedHistory: 'stored bars are capped at 300 sessions per symbol; 52-week range uses the trailing 365 days and requires at least 200 daily bars',
    };
  }

  async _evaluate(def, contexts) {
    const startedAt = this.now();
    const now = this.now();
    const isFund = def.category === 'fundamental';
    const ctx = isFund ? contexts.fundamental : contexts.technical;
    const factsMap = ctx.factsBySymbol;
    const excludedSet = new Set(def.excludedSectors || []);

    const counts = {
      total: this.universe.length,
      evaluated: 0,
      matched: 0,
      notMatched: 0,
      insufficient: 0,
      excluded: 0,
    };
    const matches = [];
    const excludedSymbols = [];
    const insufficientSamples = [];
    const gaps = new Map();
    const MAX_SAMPLES = 50;

    for (const entry of this.universe) {
      if (!entry || !entry.sym) continue;
      const base = baseSymbol(entry.sym);
      if (excludedSet.has(entry.sector)) {
        counts.excluded++;
        excludedSymbols.push(base);
        continue;
      }
      counts.evaluated++;
      const facts = factsMap.get(base) || {};
      const ev = evaluateDefinition(def, facts);

      if (ev.status === 'matched') {
        counts.matched++;
        const item = {
          symbol: base,
          yahooSymbol: entry.sym,
          name: entry.name || base,
          sector: entry.sector || null,
          industry: entry.industry || null,
          cap: entry.cap || null,
          passCount: ev.passCount,
          totalCount: ev.totalCount,
          criteria: ev.criteria,
        };
        if (isFund) {
          const m = ctx.meta.get(base);
          item.fundamentalFetchedAt = m?.fetchedAt || null;
          item.fundamentalStale = m ? m.stale : true;
          item.fundamentalAgeHours = m && m.ageHours != null ? Math.round(m.ageHours * 10) / 10 : null;
        } else {
          item.priceAsOf = facts.lastBarDate || null;
        }
        matches.push(item);
      } else if (ev.status === 'not_matched') {
        counts.notMatched++;
      } else {
        counts.insufficient++;
        for (const label of ev.missingInputs) {
          gaps.set(label, (gaps.get(label) || 0) + 1);
        }
        if (insufficientSamples.length < MAX_SAMPLES) {
          insufficientSamples.push({
            symbol: base,
            name: entry.name || base,
            sector: entry.sector || null,
            missingInputs: ev.missingInputs,
            missingCount: ev.missingCount,
            failCount: ev.failCount,
          });
        }
      }
    }

    const dataGaps = [...gaps.entries()]
      .map(([criterion, missingSymbols]) => ({
        criterion,
        missingSymbols,
        shareOfEvaluatedPct: counts.evaluated ? Math.round((missingSymbols / counts.evaluated) * 1000) / 10 : null,
      }))
      .sort((a, b) => b.missingSymbols - a.missingSymbols || a.criterion.localeCompare(b.criterion));

    return {
      scanner: publicDefinition(def),
      generatedAt: new Date(now).toISOString(),
      durationMs: Math.max(0, this.now() - startedAt),
      universe: counts,
      matches,
      excluded: {
        count: counts.excluded,
        sectors: def.excludedSectors || [],
        symbols: excludedSymbols,
      },
      dataGaps,
      insufficientSamples: {
        items: insufficientSamples,
        shown: insufficientSamples.length,
        total: counts.insufficient,
        truncated: counts.insufficient > insufficientSamples.length,
      },
      coverage: this._coverageFor(def, ctx, contexts, counts.evaluated),
      disclaimer: DATA_DISCLAIMER,
    };
  }

  async runScanner(id, opts = {}) {
    const def = this.getDefinition(id);
    if (!def) return null;
    const contexts = { fundamental: null, technical: null };
    if (def.category === 'fundamental') {
      contexts.fundamental = await this._loadFundamentalContext();
    } else {
      contexts.technical = await this._loadTechnicalContext(opts);
    }
    return this._evaluate(def, contexts);
  }

  async runSummaries(opts = {}) {
    const [fundamental, technical] = await Promise.all([
      this._loadFundamentalContext(),
      this._loadTechnicalContext(opts),
    ]);
    const contexts = { fundamental, technical };
    const summaries = [];
    for (const def of DEFINITIONS) {
      const r = await this._evaluate(def, contexts);
      summaries.push({
        id: def.id,
        code: def.code,
        name: def.name,
        category: def.category,
        universe: r.universe,
        coverage: r.coverage,
        topDataGaps: r.dataGaps.slice(0, 3),
      });
    }
    return {
      generatedAt: new Date(this.now()).toISOString(),
      universeTotal: this.universe.length,
      definitions: summaries,
      disclaimer: DATA_DISCLAIMER,
    };
  }

  async listDirectory() {
    const now = this.now();
    let cacheStats = { available: false, symbols: 0, fresh: 0, stale: 0, latestFetchedAt: null };
    if (this.fundamentals && typeof this.fundamentals.cacheStats === 'function') {
      try {
        cacheStats = await this.fundamentals.cacheStats();
      } catch (e) {
        cacheStats = { available: false, symbols: 0, fresh: 0, stale: 0, latestFetchedAt: null, error: e.message };
      }
    }
    let barFreshness = null;
    if (this.barStore && typeof this.barStore.freshness === 'function') {
      try { barFreshness = await this.barStore.freshness(); } catch (e) { barFreshness = { ok: false, error: e.message }; }
    }
    const universeTotal = this.universe.length;
    return {
      generatedAt: new Date(now).toISOString(),
      universeTotal,
      fundamentalsCache: {
        ...cacheStats,
        missing: Math.max(0, universeTotal - (cacheStats.symbols || 0)),
        coveragePct: universeTotal ? Math.round(((cacheStats.symbols || 0) / universeTotal) * 1000) / 10 : null,
      },
      priceBars: barFreshness,
      syncStatus: typeof this.fundamentals?.syncStatus === 'function' ? this.fundamentals.syncStatus() : null,
      definitions: DEFINITIONS.map(publicDefinition),
      disclaimer: DATA_DISCLAIMER,
    };
  }
}

module.exports = ScannerDirectoryService;
