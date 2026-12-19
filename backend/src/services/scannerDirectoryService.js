/**
 * scannerDirectoryService.js — loads facts and evaluates the 29 scanners.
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
const {
  computeBreadth,
  computeRegimeChecks,
  computeStockChecks,
  STOCK_CHECK_CATALOG,
  REGIME_CHECK_CATALOG,
  HYPE_NOTE,
} = require('../engines/swingFramework');

function envInt(name, fallback, min, max) {
  const n = parseInt(process.env[name], 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function baseSymbol(sym) {
  return String(sym || '').replace(/\.NS$/i, '').toUpperCase();
}

function textValue(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s || null;
}

function normalizeYahooSector(yahoo) {
  const sector = textValue(yahoo?.sector);
  const industry = textValue(yahoo?.industry);
  if (!sector && !industry) return { sector: null, industry: null };
  const hay = `${sector || ''} ${industry || ''}`.toLowerCase();
  let normalized = sector || industry;
  if (/insurance/.test(hay)) normalized = 'Insurance';
  else if (/housing finance|mortgage/.test(hay)) normalized = 'Housing Finance';
  else if (/\bbank(s|ing)?\b/.test(hay)) normalized = 'Banking';
  else if (/credit services|consumer finance|financial conglomerates|microfinance|nbfc|non[- ]bank|leasing/.test(hay)) normalized = 'NBFC';
  else if (sector === 'Utilities' || /power|electric utilities|renewable/.test(hay)) normalized = 'Power';
  return { sector: normalized, industry: industry || sector };
}

function publicDefinition(def) {
  const { criteria, ...rest } = def;
  return rest;
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function toNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function round2(v) {
  const n = toNum(v);
  return n == null ? null : Math.round(n * 100) / 100;
}

function dateOnly(iso) {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null;
}

function capBucket(marketCapCr) {
  const mc = toNum(marketCapCr);
  if (mc == null || mc <= 0) return null;
  if (mc >= 20000) return 'Large';
  if (mc >= 5000) return 'Mid';
  if (mc >= 1000) return 'Small';
  return 'Micro';
}

const FUNDAMENTAL_METRIC_KEYS = [
  ['marketCapCr', 'marketCapCr'],
  ['currentPrice', 'currentPrice'],
  ['pe', 'pe'],
  ['industryPe', 'industryPe'],
  ['pegRatio', 'pegRatio'],
  ['priceToBook', 'priceToBook'],
  ['bookValue', 'bookValue'],
  ['rocePct', 'rocePct'],
  ['roePct', 'roePct'],
  ['debtToEquity', 'debtToEquity'],
  ['opmPct', 'opmPct'],
  ['avgOpm5YPct', 'avgOpm5YPct'],
  ['dividendYieldPct', 'dividendYieldPct'],
  ['earningsYieldPct', 'earningsYieldPct'],
  ['salesGrowth3Pct', 'salesGrowth3Pct'],
  ['salesGrowth5Pct', 'salesGrowth5Pct'],
  ['salesGrowth10Pct', 'salesGrowth10Pct'],
  ['profitGrowth3Pct', 'profitGrowth3Pct'],
  ['profitGrowth5Pct', 'profitGrowth5Pct'],
  ['profitGrowth10Pct', 'profitGrowth10Pct'],
  ['promoterHoldingPct', 'promoterHoldingPct'],
  ['fiiHoldingPct', 'fiiHoldingPct'],
  ['diiHoldingPct', 'diiHoldingPct'],
  ['high52', 'high52'],
  ['low52', 'low52'],
  ['priceVs52wHighPct', 'priceVs52wHighPct'],
];

const SWING_METRIC_KEYS = [
  ['sma50', 'sma50'],
  ['sma150', 'sma150'],
  ['sma200', 'sma200'],
  ['sma200Prev1M', 'sma200Prev1M'],
  ['high52', 'high52'],
  ['low52', 'low52'],
  ['return6MPct', 'return6MPct'],
  ['benchmarkReturn6MPct', 'benchmarkReturn6MPct'],
  ['relativeStrength6MPct', 'relativeStrength6MPct'],
  ['volumeRatio20', 'volumeRatio20'],
  ['atr14', 'atr14'],
  ['atr14ChangePct', 'atr14ChangePct'],
  ['rsi2', 'rsi2'],
  ['cupDepthPct', 'cupDepthPct'],
  ['cupRecoveryPct', 'cupRecoveryPct'],
  ['handleDepthPct', 'handleDepthPct'],
  ['barsCount', 'barsCount'],
];

function pickMetrics(facts, keys) {
  const out = {};
  for (const [outKey, factKey] of keys) {
    const v = round2(facts[factKey]);
    if (v != null) out[outKey] = v;
  }
  return out;
}

function fundamentalQuote(facts, price, fetchedAt) {
  if (price && price.close != null) {
    return {
      price: round2(price.close),
      prevClose: round2(price.prevClose),
      changePct: round2(price.changePct),
      asOf: price.date || null,
      source: 'bar',
    };
  }
  const snap = round2(facts.currentPrice);
  if (snap == null) return null;
  return {
    price: snap,
    prevClose: null,
    changePct: null,
    asOf: dateOnly(fetchedAt),
    source: 'screener',
  };
}

function swingQuote(facts) {
  const price = round2(facts.close);
  if (price == null) return null;
  const prev = round2(facts.prevClose);
  const changePct = prev != null && prev > 0 && facts.close != null
    ? round2(((facts.close - facts.prevClose) / facts.prevClose) * 100)
    : null;
  return {
    price,
    prevClose: prev,
    changePct,
    asOf: facts.lastBarDate || null,
    source: 'bar',
  };
}

class ScannerDirectoryService {
  constructor(opts = {}) {
    this.db = opts.db || null;
    this.market = opts.market || null;
    this.barStore = opts.barStore || this.market?.barStore || null;
    this.fundamentals = opts.fundamentals || null;
    this.universeService = opts.universeService || null;
    this.universe = Array.isArray(opts.universe) ? opts.universe : UNIVERSE;
    this.now = opts.now || (() => Date.now());
    this.technicalCacheTtlMs = opts.technicalCacheTtlMs ?? envInt('SCANNER_DIRECTORY_TECH_TTL_MS', 30 * 60 * 1000, 0, 24 * 3600 * 1000);
    this.fundamentalCacheTtlMs = opts.fundamentalCacheTtlMs ?? envInt('SCANNER_DIRECTORY_FUND_TTL_MS', 30 * 60 * 1000, 0, 24 * 3600 * 1000);
    this.benchmarkCacheTtlMs = opts.benchmarkCacheTtlMs ?? envInt('SCANNER_DIRECTORY_BENCHMARK_TTL_MS', 15 * 60 * 1000, 0, 24 * 3600 * 1000);
    this._technicalCache = null;
    this._fundamentalCache = null;
    this._benchmarkCache = null;
    this._priceCache = null;
  }

  invalidateTechnicalCache() {
    this._technicalCache = null;
    this._priceCache = null;
    this._benchmarkCache = null;
  }

  invalidateFundamentalCache() {
    this._fundamentalCache = null;
  }

  invalidateCaches() {
    this.invalidateTechnicalCache();
    this.invalidateFundamentalCache();
  }

  definitions() {
    return DEFINITIONS;
  }

  getDefinition(id) {
    if (!id) return null;
    return DEFINITIONS_BY_ID[String(id)] || null;
  }

  async _loadUniverse() {
    if (this.universeService && typeof this.universeService.getUniverse === 'function') {
      try {
        const u = await this.universeService.getUniverse();
        if (u && Array.isArray(u.entries) && u.entries.length) {
          return {
            entries: u.entries,
            total: u.entries.length,
            source: u.source || 'nse-equity-list',
            refreshedAt: u.refreshedAt || null,
            version: u.version || `${u.source || 'nse'}:${u.entries.length}`,
          };
        }
      } catch (e) {
        console.warn('[ScannerDirectory] universe load failed, using static fallback:', e.message);
      }
    }
    return {
      entries: this.universe,
      total: this.universe.length,
      source: 'static-universe',
      refreshedAt: null,
      version: `static-universe:${this.universe.length}`,
    };
  }

  _mergeEntries(entries, fundamentalCtx) {
    const meta = fundamentalCtx?.meta;
    if (!meta || !meta.size) return entries;
    return entries.map(entry => {
      if (!entry || !entry.sym) return entry;
      const base = baseSymbol(entry.sym);
      const m = meta.get(base);
      if (!m) return entry;
      const norm = normalizeYahooSector(m.yahoo || {});
      return {
        ...entry,
        name: (entry.name && entry.name !== base) ? entry.name : (m.name || entry.name || base),
        sector: entry.sector || norm.sector || null,
        industry: entry.industry || norm.industry || null,
      };
    });
  }

  async _loadFundamentalContext(entries = this.universe, universeVersion = null, opts = {}) {
    const force = opts.refresh === true || opts.refreshFundamentals === true;
    const now = this.now();
    const cacheVersion = universeVersion || `n:${entries.length}`;
    if (!force && this._fundamentalCache && this._fundamentalCache.version === cacheVersion && now - this._fundamentalCache.at < this.fundamentalCacheTtlMs) {
      return this._fundamentalCache.context;
    }

    const factsBySymbol = new Map();
    const meta = new Map();
    let records = new Map();
    if (this.fundamentals && typeof this.fundamentals.getCachedMany === 'function') {
      const baseSymbols = [...new Set(entries.map(e => baseSymbol(e.sym)).filter(Boolean))];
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
    const context = {
      factsBySymbol,
      meta,
      recordsCount: records.size,
      ttlMs,
      databaseConfigured: !!this.db,
    };
    this._fundamentalCache = { at: now, version: cacheVersion, context };
    return context;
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

  async _loadTechnicalContext(entries = this.universe, universeVersion = null, opts = {}) {
    const force = opts.refresh === true || opts.refreshTechnical === true;
    const now = this.now();
    const cacheVersion = universeVersion || `n:${entries.length}`;
    if (!force && this._technicalCache && this._technicalCache.version === cacheVersion && now - this._technicalCache.at < this.technicalCacheTtlMs) {
      return this._technicalCache;
    }

    const baseSymbols = [...new Set(entries.map(e => baseSymbol(e.sym)).filter(Boolean))];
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
      at: now,
      factsBySymbol,
      benchmarkBars: benchNorm,
      benchmarkBarsCount: benchNorm.length,
      benchmarkReturn6MPct: benchmarkReturn,
      benchmarkAvailable: benchNorm.length > 0,
      breadth: computeBreadth(barsMap),
      version: cacheVersion,
      entries: entries,
    };
    this._technicalCache = context;
    return context;
  }

  async _loadPriceContext(entries = this.universe, universeVersion = null, opts = {}) {
    const force = opts.refresh === true || opts.refreshTechnical === true || opts.refreshPrices === true;
    const now = this.now();
    const cacheVersion = universeVersion || `n:${entries.length}`;
    if (!force && this._priceCache && this._priceCache.version === cacheVersion && now - this._priceCache.at < this.technicalCacheTtlMs) {
      return this._priceCache.map;
    }

    const baseSymbols = [...new Set(entries.map(e => baseSymbol(e.sym)).filter(Boolean))];
    const map = new Map();
    if (this.barStore && typeof this.barStore.getDailyMany === 'function') {
      try {
        const barsMap = await this.barStore.getDailyMany(baseSymbols, 2);
        for (const [sym, bars] of barsMap || []) {
          if (!Array.isArray(bars) || !bars.length) continue;
          const last = bars[bars.length - 1];
          const prev = bars.length > 1 ? bars[bars.length - 2] : null;
          const close = toNum(last?.c);
          if (close == null || close <= 0) continue;
          const prevClose = prev ? toNum(prev.c) : null;
          const t = toNum(last.t);
          map.set(sym, {
            close,
            prevClose: prevClose != null && prevClose > 0 ? prevClose : null,
            changePct: prevClose != null && prevClose > 0 ? ((close - prevClose) / prevClose) * 100 : null,
            date: t != null ? new Date(t).toISOString().slice(0, 10) : null,
          });
        }
      } catch (e) {
        console.warn('[ScannerDirectory] price context bars read failed:', e.message);
      }
    }
    this._priceCache = { at: now, map, version: cacheVersion };
    return map;
  }

  _coverageFor(def, ctx, contexts, evaluated, entries) {
    if (def.category === 'fundamental') {
      let cached = 0;
      let fresh = 0;
      let stale = 0;
      let latestMs = null;
      for (const entry of entries) {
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
    for (const entry of entries) {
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

  async _evaluate(def, contexts, entries, opts = {}) {
    const startedAt = this.now();
    const now = this.now();
    const isFund = def.category === 'fundamental';
    const ctx = isFund ? contexts.fundamental : contexts.technical;
    const factsMap = ctx.factsBySymbol;
    const excludedSet = new Set(def.excludedSectors || []);

    const counts = {
      total: entries.length,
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

    for (const entry of entries) {
      if (!entry || !entry.sym) continue;
      const base = baseSymbol(entry.sym);
      
      // Check if sector is excluded (including unknown sector case)
      if (excludedSet.has(entry.sector)) {
        counts.excluded++;
        excludedSymbols.push(base);
        continue;
      }
      
      // Handle unknown sector exclusion: if excludedSectors is specified but sector is null
      const isUnclassifiedExclusion = excludedSet.size > 0 && !entry.sector;
      if (isUnclassifiedExclusion) {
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
          item.marketCapCr = round2(facts.marketCapCr);
          if (!item.cap) item.cap = capBucket(facts.marketCapCr);
          const price = contexts.prices instanceof Map ? contexts.prices.get(base) : null;
          item.quote = fundamentalQuote(facts, price, item.fundamentalFetchedAt);
          item.metrics = pickMetrics(facts, FUNDAMENTAL_METRIC_KEYS);
        } else {
          item.priceAsOf = facts.lastBarDate || null;
          item.quote = swingQuote(facts);
          item.metrics = pickMetrics(facts, SWING_METRIC_KEYS);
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

    let framework = null;
    if (def.category === 'swing' && opts.withFramework === true) {
      const bench = normalizeBars(ctx.benchmarkBars || []);
      const breadth = ctx.breadth || null;
      const matchSymbols = matches.map(m => m.symbol);
      let matchBars = new Map();
      const matchFundamentals = new Map();
      if (matchSymbols.length) {
        if (this.barStore && typeof this.barStore.getDailyMany === 'function') {
          try {
            matchBars = await this.barStore.getDailyMany(matchSymbols, 400);
          } catch (e) {
            console.warn('[ScannerDirectory] framework bars read failed:', e.message);
            matchBars = new Map();
          }
        }
        if (this.fundamentals && typeof this.fundamentals.getCachedMany === 'function') {
          try {
            const rows = await this.fundamentals.getCachedMany(matchSymbols);
            for (const [sym, row] of rows || []) {
              const built = row && typeof this.fundamentals.factsFromRow === 'function'
                ? this.fundamentals.factsFromRow(row)
                : null;
              if (built && built.facts) matchFundamentals.set(sym, built.facts);
            }
          } catch (e) {
            console.warn('[ScannerDirectory] framework fundamentals read failed:', e.message);
          }
        }
      }
      for (const m of matches) {
        const bars = matchBars.get(m.symbol) || [];
        const facts = factsMap.get(m.symbol) || computeSwingFacts(bars, bench);
        m.framework = computeStockChecks(bars, facts, {
          benchmarkBars: bench,
          fundamentals: matchFundamentals.get(m.symbol) || null,
        });
      }
      framework = {
        generatedAt: new Date(this.now()).toISOString(),
        regime: computeRegimeChecks(bench, breadth),
        regimeCatalog: REGIME_CHECK_CATALOG,
        stockCatalog: STOCK_CHECK_CATALOG,
        breadth,
        note: HYPE_NOTE,
      };
    }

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
      coverage: this._coverageFor(def, ctx, contexts, counts.evaluated, entries || []),
      framework,
      disclaimer: DATA_DISCLAIMER,
    };
  }

  async runScanner(id, opts = {}) {
    const def = this.getDefinition(id);
    if (!def) return null;
    
    const u = await this._loadUniverse();
    let entries = u.entries;
    const contexts = { fundamental: null, technical: null };
    
    if (def.category === 'fundamental') {
      contexts.fundamental = await this._loadFundamentalContext(entries, u.version, opts);
      entries = this._mergeEntries(entries, contexts.fundamental);
      contexts.prices = await this._loadPriceContext(entries, u.version, opts);
    } else {
      contexts.technical = await this._loadTechnicalContext(entries, u.version, opts);
    }
    
    return this._evaluate(def, contexts, entries, { withFramework: opts.withFramework === true });
  }

  async runSummaries(opts = {}) {
    const u = await this._loadUniverse();
    const entries = u.entries;
    
    const [fundamental, technical] = await Promise.all([
      this._loadFundamentalContext(entries, u.version, opts),
      this._loadTechnicalContext(entries, u.version, opts),
    ]);
    
    const mergedEntries = this._mergeEntries(entries, fundamental);
    const contexts = { fundamental, technical };
    
    const summaries = [];
    for (const def of DEFINITIONS) {
      const r = await this._evaluate(def, contexts, mergedEntries, u);
      const coverage = this._coverageFor(def, def.category === 'fundamental' ? fundamental : technical, contexts, r.universe.evaluated, mergedEntries);
      summaries.push({
        id: def.id,
        code: def.code,
        name: def.name,
        category: def.category,
        universe: r.universe,
        coverage,
        topDataGaps: r.dataGaps.slice(0, 3),
      });
    }
    
    return {
      generatedAt: new Date(this.now()).toISOString(),
      universeTotal: u.total,
      universeSource: u.source,
      universeRefreshedAt: u.refreshedAt,
      definitions: summaries,
      disclaimer: DATA_DISCLAIMER,
    };
  }

  async listDirectory() {
    const now = this.now();
    let cacheStats = { available: false, symbols: 0, fresh: 0, stale: 0, latestFetchedAt: null };
    if (this.fundamentals && typeof this.fundamentals.cacheStats === 'function') {
      try {
        const u = await this._loadUniverse();
        cacheStats = await this.fundamentals.cacheStats(u.entries.map(e => baseSymbol(e.sym)));
      } catch (e) {
        cacheStats = { available: false, symbols: 0, fresh: 0, stale: 0, latestFetchedAt: null, error: e.message };
      }
    }
    let barFreshness = null;
    if (this.barStore && typeof this.barStore.freshness === 'function') {
      try { barFreshness = await this.barStore.freshness(); } catch (e) { barFreshness = { ok: false, error: e.message }; }
    }
    const u = await this._loadUniverse();
    const universeTotal = u.total;
    const baseSymbols = u.entries.map(e => baseSymbol(e.sym));
    return {
      generatedAt: new Date(now).toISOString(),
      universeTotal,
      universeSource: u.source,
      universeRefreshedAt: u.refreshedAt,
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
