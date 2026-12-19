/**
 * fundamentalsService.js — cached Screener.in fundamentals + Yahoo enrichment.
 *
 * Design:
 *   - Network access is explicit: syncSymbols() is sequential, throttled and
 *     resumable. Normal scanner reads never fetch upstream pages.
 *   - Only real fetched values are stored. Missing metrics remain null.
 *   - Cache is a snapshot: fetchedAt is the company-page fetch time; stale
 *     snapshots are still labelled with their age, never presented as live.
 *   - Fail-soft without PostgreSQL: sync can fetch in memory for a caller, but
 *     cache reads return null.
 */

'use strict';

const axios = require('axios');
const { parseScreenerHtml } = require('./screenerParser');
const { buildFundamentalFacts } = require('../engines/fundamentalFacts');

const SCREENER_BASE = 'https://www.screener.in';
const YAHOO_QUOTE_SUMMARY = 'https://query1.finance.yahoo.com/v10/finance/quoteSummary';
const YAHOO_CRUMB = 'https://query1.finance.yahoo.com/v1/test/getcrumb';
const YAHOO_COOKIE_SEED = 'https://fc.yahoo.com';

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-IN,en;q=0.9',
};

function envInt(name, fallback, min, max) {
  const n = parseInt(process.env[name], 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function cleanSymbol(symbol) {
  return String(symbol || '').replace(/\.NS$/i, '').trim().toUpperCase();
}

function rawNum(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v === 'object' && typeof v.raw === 'number' && Number.isFinite(v.raw)) return v.raw;
  return null;
}

function rawText(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s || null;
}

function parseRetryAfterMs(value) {
  if (!value) return null;
  const asNumber = Number(value);
  if (Number.isFinite(asNumber) && asNumber >= 0) return asNumber * 1000;
  const date = Date.parse(String(value));
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? t : null;
}

class FundamentalsService {
  constructor(db, opts = {}) {
    this.db = db || null;
    this.http = opts.http || axios;
    this.now = opts.now || (() => Date.now());
    this.sleep = opts.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.throttleMs = opts.throttleMs ?? envInt('FUNDAMENTALS_THROTTLE_MS', 4500, 0, 60000);
    this.ttlHours = opts.ttlHours ?? envInt('FUNDAMENTALS_CACHE_TTL_HOURS', 168, 1, 24 * 365);
    this.timeoutMs = opts.timeoutMs ?? envInt('FUNDAMENTALS_REQUEST_TIMEOUT_MS', 20000, 1000, 120000);
    this.yahooSessionTtlMs = opts.yahooSessionTtlMs ?? 60 * 60 * 1000;
    this._lastScreenerAt = 0;
    this._yahooSession = null;
    this.isSyncing = false;
    this.lastSync = null;
    this.httpHeaders = opts.headers || BROWSER_HEADERS;
  }

  ttlMs() {
    return this.ttlHours * 3600 * 1000;
  }

  // ── Cache (PostgreSQL) ────────────────────────────────────────────────────

  async getCached(symbol) {
    const sym = cleanSymbol(symbol);
    if (!this.db || !sym) return null;
    try {
      const { rows } = await this.db.query(
        `SELECT symbol, data, source, fetched_at
           FROM stock_fundamentals
          WHERE symbol = $1`,
        [sym]
      );
      if (!rows.length) return null;
      const row = rows[0];
      let data = row.data;
      if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { return null; }
      }
      if (!data || typeof data !== 'object') return null;
      const fetchedAtMs = toMs(row.fetched_at);
      return {
        symbol: sym,
        data,
        source: row.source || 'screener.in',
        fetchedAt: fetchedAtMs ? new Date(fetchedAtMs).toISOString() : null,
        fetchedAtMs,
      };
    } catch (e) {
      console.warn(`[Fundamentals] cache read failed for ${sym}:`, e.message);
      return null;
    }
  }

  async getCachedMany(symbols) {
    const map = new Map();
    if (!this.db || !Array.isArray(symbols) || !symbols.length) return map;
    const cleaned = [...new Set(symbols.map(cleanSymbol).filter(Boolean))];
    if (!cleaned.length) return map;
    try {
      const { rows } = await this.db.query(
        `SELECT symbol, data, source, fetched_at
           FROM stock_fundamentals
          WHERE symbol = ANY($1::text[])`,
        [cleaned]
      );
      for (const row of rows) {
        let data = row.data;
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch { continue; }
        }
        if (!data || typeof data !== 'object') continue;
        const fetchedAtMs = toMs(row.fetched_at);
        map.set(row.symbol, {
          symbol: row.symbol,
          data,
          source: row.source || 'screener.in',
          fetchedAt: fetchedAtMs ? new Date(fetchedAtMs).toISOString() : null,
          fetchedAtMs,
        });
      }
    } catch (e) {
      console.warn('[Fundamentals] bulk cache read failed:', e.message);
    }
    return map;
  }

  async _freshSymbolSet(symbols) {
    const fresh = new Set();
    if (!this.db || !Array.isArray(symbols) || !symbols.length) return fresh;
    const cleaned = [...new Set(symbols.map(cleanSymbol).filter(Boolean))];
    if (!cleaned.length) return fresh;
    const cutoff = this.now() - this.ttlMs();
    try {
      const { rows } = await this.db.query(
        `SELECT symbol
           FROM stock_fundamentals
          WHERE symbol = ANY($1::text[])
            AND fetched_at IS NOT NULL
            AND fetched_at >= $2::timestamptz`,
        [cleaned, new Date(cutoff).toISOString()]
      );
      for (const row of rows) {
        // Rows are filtered by the SQL cutoff; honour a fetched_at supplied by
        // test fakes/legacy callers when present.
        if (row.fetched_at != null) {
          const ms = toMs(row.fetched_at);
          if (ms == null || ms < cutoff) continue;
        }
        fresh.add(row.symbol);
      }
    } catch (e) {
      console.warn('[Fundamentals] freshness probe failed:', e.message);
    }
    return fresh;
  }

  async saveSnapshot(symbol, snapshot) {
    const sym = cleanSymbol(symbol);
    if (!this.db || !sym || !snapshot) return false;
    try {
      const fetchedAt = snapshot.fetchedAt || new Date(this.now()).toISOString();
      await this.db.query(
        `INSERT INTO stock_fundamentals (symbol, data, source, fetched_at, updated_at)
         VALUES ($1, $2::jsonb, $3, $4::timestamptz, NOW())
         ON CONFLICT (symbol) DO UPDATE SET
           data = EXCLUDED.data,
           source = EXCLUDED.source,
           fetched_at = EXCLUDED.fetched_at,
           updated_at = NOW()`,
        [sym, JSON.stringify(snapshot), snapshot.source || 'screener.in', fetchedAt]
      );
      return true;
    } catch (e) {
      console.warn(`[Fundamentals] cache write failed for ${sym}:`, e.message);
      return false;
    }
  }

  async cacheStats(symbols = null) {
    if (!this.db) {
      return { available: false, symbols: 0, fresh: 0, stale: 0, latestFetchedAt: null, ttlHours: this.ttlHours };
    }
    let cleaned = null;
    if (Array.isArray(symbols)) {
      cleaned = [...new Set(symbols.map(cleanSymbol).filter(Boolean))];
      if (!cleaned.length) {
        return { available: true, symbols: 0, fresh: 0, stale: 0, latestFetchedAt: null, ttlHours: this.ttlHours };
      }
    }
    try {
      const cutoff = new Date(this.now() - this.ttlMs());
      const where = cleaned ? 'WHERE symbol = ANY($2::text[])' : '';
      const params = cleaned ? [cutoff, cleaned] : [cutoff];
      const { rows } = await this.db.query(
        `SELECT COUNT(*)::int AS symbols,
                COUNT(*) FILTER (WHERE fetched_at >= $1::timestamptz)::int AS fresh,
                MAX(fetched_at) AS latest
           FROM stock_fundamentals
           ${where}`,
        params
      );
      const r = rows[0] || {};
      const symbols = r.symbols || 0;
      const fresh = r.fresh || 0;
      return {
        available: true,
        symbols,
        fresh,
        stale: Math.max(0, symbols - fresh),
        latestFetchedAt: r.latest ? new Date(r.latest).toISOString() : null,
        ttlHours: this.ttlHours,
      };
    } catch (e) {
      return { available: false, symbols: 0, fresh: 0, stale: 0, latestFetchedAt: null, ttlHours: this.ttlHours, error: e.message };
    }
  }

  // ── Facts read ────────────────────────────────────────────────────────────

  /**
   * Cached truths for one symbol. Never fetches. Returns null when uncached.
   */
  async getFacts(symbol) {
    const row = await this.getCached(symbol);
    return this.factsFromRow(row);
  }

  factsFromRow(row) {
    if (!row || !row.data) return null;
    let facts;
    try {
      facts = buildFundamentalFacts(row.data, row.data.yahoo || {});
    } catch (e) {
      return null;
    }
    const fetchedAtMs = row.fetchedAtMs ?? null;
    const ageMs = fetchedAtMs != null ? Math.max(0, this.now() - fetchedAtMs) : null;
    return {
      facts,
      fetchedAt: row.fetchedAt || null,
      ageMs,
      ageHours: ageMs != null ? ageMs / 3600000 : null,
      stale: ageMs != null ? ageMs > this.ttlMs() : true,
      source: row.source || 'screener.in',
      name: row.data.name || null,
      yahoo: row.data.yahoo || null,
    };
  }

  factsFromSnapshotRecords(records) {
    // records: Map<symbol, {data, fetchedAt...}>
    const out = new Map();
    for (const [sym, row] of records) {
      const f = this.factsFromRow(row);
      if (f) out.set(sym, f);
    }
    return out;
  }

  // ── Screener fetch/parse ──────────────────────────────────────────────────

  async _getText(url) {
    try {
      const resp = await this.http.get(url, {
        headers: this.httpHeaders,
        timeout: this.timeoutMs,
        responseType: 'text',
      });
      return typeof resp.data === 'string' ? resp.data : String(resp.data == null ? '' : resp.data);
    } catch (e) {
      const status = e.response?.status ?? null;
      if (status === 429) {
        const retryAfterMs = parseRetryAfterMs(e.response?.headers?.['retry-after'] ?? e.response?.headers?.get?.('retry-after'));
        const err = new Error('Screener rate limit (HTTP 429)');
        err.code = 'RATE_LIMITED';
        err.status = 429;
        err.retryAfterMs = retryAfterMs;
        throw err;
      }
      const err = new Error(status ? `Screener HTTP ${status}` : `Screener request failed: ${e.message}`);
      err.code = status === 404 ? 'NOT_FOUND' : (/timeout/i.test(e.message) || e.code === 'ECONNABORTED' ? 'TIMEOUT' : 'SCREENER_FETCH_FAILED');
      err.status = status;
      throw err;
    }
  }

  async fetchScreenerHtml(symbol, mode = 'consolidated') {
    const sym = cleanSymbol(symbol);
    if (!sym) {
      const err = new Error('invalid symbol');
      err.code = 'INVALID_SYMBOL';
      throw err;
    }
    const path = mode === 'consolidated'
      ? `/company/${encodeURIComponent(sym)}/consolidated/`
      : `/company/${encodeURIComponent(sym)}/`;
    return this._getText(`${SCREENER_BASE}${path}`);
  }

  /**
   * Fetch + parse company page with consolidated -> standalone fallback.
   * @returns {Object} normalized parsed snapshot
   */
  async fetchScreenerSnapshot(symbol) {
    const sym = cleanSymbol(symbol);
    if (!sym) {
      const err = new Error('invalid symbol');
      err.code = 'INVALID_SYMBOL';
      throw err;
    }
    const errors = [];
    for (const mode of ['consolidated', 'standalone']) {
      let html;
      try {
        html = await this.fetchScreenerHtml(sym, mode);
      } catch (e) {
        if (e.code === 'RATE_LIMITED') throw e;
        errors.push(e);
        // Only a missing consolidated page justifies the standalone fallback.
        // Network/timeout errors on the first attempt are also retried once
        // against standalone, then reported.
        continue;
      }
      try {
        const parsed = parseScreenerHtml(html, sym);
        return {
          ...parsed,
          source: 'screener.in',
          sourceUrl: `${SCREENER_BASE}/company/${encodeURIComponent(sym)}/${mode === 'consolidated' ? 'consolidated/' : ''}`,
          fetchMode: mode,
        };
      } catch (e) {
        if (e.code === 'RATE_LIMITED') throw e;
        errors.push(e);
        // Unrecognized consolidated page: try standalone next.
      }
    }
    const first = errors[0] || new Error('Screener page unavailable');
    const err = new Error(first.message || 'Screener page unavailable');
    err.code = first.code || 'SCREENER_FETCH_FAILED';
    err.status = first.status || null;
    throw err;
  }

  // ── Yahoo enrichment ──────────────────────────────────────────────────────

  _cookieHeader(resp) {
    const raw = resp?.headers?.['set-cookie'] ||
      (typeof resp?.headers?.get === 'function' ? resp.headers.get('set-cookie') : null);
    const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
    return list.map(c => String(c).split(';')[0].trim()).filter(Boolean).join('; ');
  }

  async _ensureYahooSession(force = false) {
    const now = this.now();
    if (!force && this._yahooSession && this._yahooSession.expiresAt > now) return this._yahooSession;

    const seed = await this.http.get(YAHOO_COOKIE_SEED, {
      headers: { ...this.httpHeaders, Accept: '*/*' },
      timeout: this.timeoutMs,
      validateStatus: () => true,
      responseType: 'text',
    });
    const cookie = this._cookieHeader(seed);
    if (!cookie) {
      const err = new Error('Yahoo cookie unavailable');
      err.code = 'YAHOO_SESSION_FAILED';
      throw err;
    }
    const crumbResp = await this.http.get(YAHOO_CRUMB, {
      headers: { ...this.httpHeaders, Accept: '*/*', Cookie: cookie },
      timeout: this.timeoutMs,
      validateStatus: () => true,
      responseType: 'text',
    });
    const crumb = typeof crumbResp.data === 'string' ? crumbResp.data.trim() : '';
    if (crumbResp.status !== 200 || !crumb) {
      const err = new Error('Yahoo crumb unavailable');
      err.code = 'YAHOO_SESSION_FAILED';
      throw err;
    }
    this._yahooSession = {
      cookie,
      crumb,
      expiresAt: now + this.yahooSessionTtlMs,
    };
    return this._yahooSession;
  }

  async _fetchYahooSummary(yahooSymbol) {
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const session = await this._ensureYahooSession(attempt > 0);
        const url = `${YAHOO_QUOTE_SUMMARY}/${encodeURIComponent(yahooSymbol)}`
          + `?modules=financialData%2CdefaultKeyStatistics%2CassetProfile&crumb=${encodeURIComponent(session.crumb)}`;
        const resp = await this.http.get(url, {
          headers: {
            ...this.httpHeaders,
            Accept: 'application/json,text/plain,*/*',
            Cookie: session.cookie,
          },
          timeout: this.timeoutMs,
          validateStatus: () => true,
        });
        if (resp.status === 401 || resp.status === 403) {
          this._yahooSession = null;
          lastErr = Object.assign(new Error(`Yahoo auth rejected (HTTP ${resp.status})`), { code: 'YAHOO_AUTH' });
          continue;
        }
        if (resp.status !== 200) {
          lastErr = Object.assign(new Error(`Yahoo quoteSummary HTTP ${resp.status}`), { code: resp.status === 429 ? 'YAHOO_RATE_LIMITED' : 'YAHOO_FETCH_FAILED' });
          if (resp.status === 429) break;
          continue;
        }
        const result = resp.data?.quoteSummary?.result?.[0];
        if (!result) {
          lastErr = Object.assign(new Error('Yahoo quoteSummary returned no result'), { code: 'YAHOO_EMPTY' });
          continue;
        }
        return result;
      } catch (e) {
        lastErr = e;
        if (e.code === 'YAHOO_SESSION_FAILED') break;
      }
    }
    throw lastErr || Object.assign(new Error('Yahoo enrichment failed'), { code: 'YAHOO_FETCH_FAILED' });
  }

  /**
   * Returns enrichment fields only (no fabricated defaults). Network errors are
   * contained and reported via `error` so the Screener snapshot can still be
   * cached with missing enrichment.
   */
  async fetchYahooEnrichment(symbol) {
    const sym = cleanSymbol(symbol);
    const fetchedAt = new Date(this.now()).toISOString();
    try {
      const result = await this._fetchYahooSummary(`${sym}.NS`);
      const currentRatio = rawNum(result.financialData?.currentRatio);
      const evRaw = rawNum(result.defaultKeyStatistics?.enterpriseValue);
      const enterpriseValueCr = evRaw != null ? evRaw / 1e7 : null;
      const out = {
        currentRatio,
        enterpriseValueCr,
        fetchedAt,
      };
      const sector = rawText(result.assetProfile?.sector);
      const industry = rawText(result.assetProfile?.industry);
      if (sector) out.sector = sector;
      if (industry) out.industry = industry;
      return out;
    } catch (e) {
      return {
        currentRatio: null,
        enterpriseValueCr: null,
        fetchedAt,
        error: e.code || 'YAHOO_FETCH_FAILED',
      };
    }
  }

  // ── Sync ──────────────────────────────────────────────────────────────────

  /**
   * Fetch one symbol and (when DB is available) upsert the snapshot.
   * Throws structured errors; callers decide whether to continue.
   */
  async fetchAndStore(symbol, opts = {}) {
    const sym = cleanSymbol(symbol);
    let parsed;
    try {
      parsed = await this.fetchScreenerSnapshot(sym);
    } catch (e) {
      this._lastScreenerAt = this.now();
      throw e;
    }
    this._lastScreenerAt = this.now();

    let yahoo = { currentRatio: null, enterpriseValueCr: null, fetchedAt: new Date(this.now()).toISOString(), error: 'SKIPPED' };
    if (opts.enrichYahoo !== false) {
      try {
        yahoo = await this.fetchYahooEnrichment(sym);
      } catch (e) {
        yahoo = { currentRatio: null, enterpriseValueCr: null, fetchedAt: new Date(this.now()).toISOString(), error: e.code || 'YAHOO_FETCH_FAILED' };
      }
    }

    const snapshot = {
      ...parsed,
      symbol: sym,
      yahoo,
      fetchedAt: new Date(this.now()).toISOString(),
    };
    let saved = false;
    if (this.db && opts.persist !== false) {
      saved = await this.saveSnapshot(sym, snapshot);
    }
    return { symbol: sym, snapshot, saved };
  }

  /**
   * Sequential, throttled sync. Stops on the first Screener rate-limit signal
   * so an operator/cron can rerun after cooldown without hammering upstream.
   */
  async syncSymbols(symbols, opts = {}) {
    const startedAt = this.now();
    const clean = [...new Set((Array.isArray(symbols) ? symbols : []).map(cleanSymbol).filter(Boolean))];
    const result = {
      requested: clean.length,
      skippedFresh: 0,
      deferred: 0,
      attempted: 0,
      stored: 0,
      failed: 0,
      rateLimited: false,
      retryAfterMs: null,
      failures: [],
      durationMs: 0,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
    };
    if (this.isSyncing) {
      return { ...result, busy: true, message: 'sync already running' };
    }

    let candidates = clean;
    if (!opts.force && this.db) {
      const fresh = await this._freshSymbolSet(clean);
      candidates = clean.filter(s => !fresh.has(s));
      result.skippedFresh = clean.length - candidates.length;
    }
    const limit = Math.max(0, Number(opts.limit) || 0);
    if (limit > 0 && candidates.length > limit) {
      result.deferred = candidates.length - limit;
      candidates = candidates.slice(0, limit);
    }

    this.isSyncing = true;
    try {
      for (const sym of candidates) {
        if (opts.signal?.aborted) break;
        const wait = this.throttleMs - (this.now() - this._lastScreenerAt);
        if (wait > 0) {
          if (typeof opts.sleep === 'function') await opts.sleep(wait);
          else await this.sleep(wait);
        }
        result.attempted++;
        try {
          const r = await this.fetchAndStore(sym, opts);
          if (r.saved) result.stored++;
          if (typeof opts.onProgress === 'function') {
            try { opts.onProgress({ symbol: sym, ...r, index: result.attempted, total: candidates.length }); } catch {}
          }
        } catch (e) {
          if (e.code === 'RATE_LIMITED') {
            result.rateLimited = true;
            result.retryAfterMs = e.retryAfterMs ?? null;
            result.failures.push({ symbol: sym, code: 'RATE_LIMITED', message: e.message });
            break;
          }
          result.failed++;
          if (result.failures.length < 25) {
            result.failures.push({ symbol: sym, code: e.code || 'SYNC_FAILED', message: e.message });
          }
          if (typeof opts.onProgress === 'function') {
            try { opts.onProgress({ symbol: sym, error: e.message, code: e.code || 'SYNC_FAILED', index: result.attempted, total: candidates.length }); } catch {}
          }
        }
      }
    } finally {
      this.isSyncing = false;
      result.durationMs = Math.max(0, this.now() - startedAt);
      result.finishedAt = new Date(this.now()).toISOString();
      this.lastSync = result;
    }
    return result;
  }

  syncStatus() {
    return {
      isSyncing: this.isSyncing,
      throttleMs: this.throttleMs,
      ttlHours: this.ttlHours,
      lastSync: this.lastSync,
    };
  }
}

module.exports = FundamentalsService;
module.exports.cleanSymbol = cleanSymbol;
