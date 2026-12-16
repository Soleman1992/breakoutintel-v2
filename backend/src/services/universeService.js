'use strict';

const axios = require('axios');
const { UNIVERSE } = require('./universe');
const { parseCsv } = require('../holdings/csvParser');

const EQUITY_LIST_URLS = [
  'https://nsearchives.nseindia.com/content/equities/EQUITY_L.csv',
  'https://archives.nseindia.com/content/equities/EQUITY_L.csv',
];

const STATIC_META = new Map();
for (const entry of UNIVERSE) {
  const base = String(entry.sym || '').replace(/\.NS$/i, '').toUpperCase();
  if (base && !STATIC_META.has(base)) STATIC_META.set(base, entry);
}

function envInt(name, fallback, min, max) {
  const n = parseInt(process.env[name], 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function cleanBase(symbol) {
  return String(symbol || '').trim().toUpperCase().replace(/\.NS$/i, '');
}

function toNumber(value) {
  const text = String(value == null ? '' : value).replace(/,/g, '').trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function parseEquityListCsv(csv) {
  const rows = parseCsv(String(csv == null ? '' : csv), {
    maxRows: 20000,
    maxBytes: 8 * 1024 * 1024,
  });
  if (!rows.length) throw new Error('NSE equity list is empty');

  const headerAt = rows.slice(0, 5).findIndex(r =>
    r.some(c => String(c).trim().replace(/^\uFEFF/, '').toUpperCase() === 'SYMBOL'));
  if (headerAt < 0) throw new Error('NSE equity list header not found');

  const headers = rows[headerAt].map(c => String(c).trim().replace(/^\uFEFF/, '').toUpperCase());
  const col = (...names) => {
    for (const name of names) {
      const i = headers.indexOf(name);
      if (i >= 0) return i;
    }
    return -1;
  };
  const iSymbol = col('SYMBOL');
  const iName = col('NAME OF COMPANY', 'NAME');
  const iSeries = col('SERIES');
  const iListing = col('DATE OF LISTING');
  const iPaidUp = col('PAID UP VALUE');
  const iLot = col('MARKET LOT');
  const iIsin = col('ISIN NUMBER', 'ISIN');
  const iFace = col('FACE VALUE');

  if (iSymbol < 0) throw new Error('NSE equity list has no SYMBOL column');

  const seen = new Set();
  const out = [];
  for (const row of rows.slice(headerAt + 1)) {
    const symbol = cleanBase(row[iSymbol]);
    if (!symbol || !/^[A-Z0-9][A-Z0-9&._-]{0,49}$/.test(symbol) || seen.has(symbol)) continue;
    seen.add(symbol);
    const text = i => (i >= 0 && row[i] != null ? String(row[i]).trim() : '');
    out.push({
      symbol,
      name: text(iName) || symbol,
      series: text(iSeries).toUpperCase() || null,
      isin: text(iIsin).toUpperCase() || null,
      listing_date: text(iListing) || null,
      paid_up_value: toNumber(iPaidUp >= 0 ? row[iPaidUp] : null),
      market_lot: toNumber(iLot >= 0 ? row[iLot] : null),
      face_value: toNumber(iFace >= 0 ? row[iFace] : null),
    });
  }
  if (!out.length) throw new Error('NSE equity list has no usable symbols');
  return out;
}

function toUniverseEntry(row, fallbackSource) {
  const base = cleanBase(row.symbol);
  const meta = STATIC_META.get(base) || {};
  return {
    sym: `${base}.NS`,
    symbol: base,
    name: meta.name || row.name || base,
    sector: meta.sector || row.sector || null,
    industry: meta.industry || row.industry || null,
    cap: meta.cap || row.cap || null,
    series: row.series || null,
    isin: row.isin || null,
    source: row.source || fallbackSource || 'nse-equity-list',
  };
}

class UniverseService {
  constructor(db, opts = {}) {
    this.db = db || null;
    this.nseData = opts.nseData || null;
    this.fetchText = opts.fetchText || null;
    this.now = opts.now || (() => Date.now());
    this.cacheTtlMs = opts.cacheTtlMs ?? envInt('NSE_UNIVERSE_TTL_HOURS', 24, 1, 168) * 3600 * 1000;
    this._cache = null;
    this._refreshing = null;
    this._timer = null;
    this.lastRefresh = null;
  }

  async _fetchText(url) {
    if (typeof this.fetchText === 'function') return this.fetchText(url);
    if (this.nseData && typeof this.nseData.fetchStaticText === 'function') {
      return this.nseData.fetchStaticText(url);
    }
    const resp = await axios.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' },
      timeout: 15000,
      responseType: 'text',
    });
    return String(resp.data == null ? '' : resp.data);
  }

  async _fetchRows() {
    const errors = [];
    for (const url of EQUITY_LIST_URLS) {
      try {
        const csv = await this._fetchText(url);
        const rows = parseEquityListCsv(csv);
        return { rows, source: 'nse-equity-list', url };
      } catch (e) {
        errors.push(`${url}: ${e.message}`);
      }
    }
    if (this.nseData && typeof this.nseData.getBhavCopy === 'function') {
      try {
        const bhav = await this.nseData.getBhavCopy();
        if (bhav && bhav.ok && Array.isArray(bhav.data) && bhav.data.length) {
          const seen = new Set();
          const rows = [];
          for (const r of bhav.data) {
            const symbol = cleanBase(r && r.sym);
            if (!symbol || seen.has(symbol)) continue;
            seen.add(symbol);
            rows.push({ symbol, name: symbol, series: 'EQ' });
          }
          if (rows.length) return { rows, source: 'nse-bhavcopy', url: 'bhavcopy' };
        }
        errors.push(`bhavcopy: ${bhav && bhav.error ? bhav.error : 'empty'}`);
      } catch (e) {
        errors.push(`bhavcopy: ${e.message}`);
      }
    }
    throw new Error(`NSE equity list unavailable (${errors.join('; ')})`);
  }

  _payload(rows, source, refreshedAt) {
    const bySymbol = new Map();
    for (const row of rows) {
      const base = cleanBase(row.symbol);
      if (base && !bySymbol.has(base)) bySymbol.set(base, { ...row, symbol: base });
    }
    const entries = [];
    const seen = new Set();
    for (const staticEntry of UNIVERSE) {
      const base = cleanBase(staticEntry.sym);
      const row = bySymbol.get(base);
      if (!row || seen.has(base)) continue;
      seen.add(base);
      entries.push(toUniverseEntry(row, source));
    }
    const rest = [...bySymbol.values()]
      .filter(row => !seen.has(row.symbol))
      .sort((a, b) => a.symbol.localeCompare(b.symbol));
    for (const row of rest) entries.push(toUniverseEntry(row, source));

    const stamp = refreshedAt || new Date(this.now()).toISOString();
    return {
      entries,
      total: entries.length,
      source,
      refreshedAt: stamp,
      version: `${source}:${stamp}:${entries.length}`,
    };
  }

  _staticFallback() {
    const entries = [];
    const seen = new Set();
    for (const entry of UNIVERSE) {
      const base = cleanBase(entry.sym);
      if (!base || seen.has(base)) continue;
      seen.add(base);
      entries.push({
        ...entry,
        sym: `${base}.NS`,
        symbol: base,
        sector: entry.sector || null,
        industry: entry.industry || null,
        cap: entry.cap || null,
        series: null,
        source: 'static-universe',
      });
    }
    return {
      entries,
      total: entries.length,
      source: 'static-universe',
      refreshedAt: null,
      version: `static-universe:${entries.length}`,
    };
  }

  async _loadFromDb() {
    if (!this.db) return null;
    const { rows } = await this.db.query(
      `SELECT symbol, name, series, isin, listing_date, paid_up_value, market_lot,
              face_value, sector, industry, cap, source, fetched_at
         FROM nse_universe
        WHERE active = TRUE
        ORDER BY symbol`,
    );
    return rows || [];
  }

  async _persist(rows, source) {
    if (!this.db) return false;
    const symbols = rows.map(r => cleanBase(r.symbol)).filter(Boolean);
    if (!symbols.length) return false;
    const batchSize = 200;
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const params = [];
      const values = batch.map((r, idx) => {
        const base = idx * 9;
        params.push(
          cleanBase(r.symbol),
          r.name || null,
          r.series || null,
          r.isin || null,
          r.listing_date || null,
          r.paid_up_value ?? null,
          r.market_lot ?? null,
          r.face_value ?? null,
          source || 'nse-equity-list',
        );
        return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},NOW(),TRUE)`;
      });
      await this.db.query(
        `INSERT INTO nse_universe
           (symbol, name, series, isin, listing_date, paid_up_value, market_lot,
            face_value, source, fetched_at, active)
         VALUES ${values.join(',')}
         ON CONFLICT (symbol) DO UPDATE SET
           name = EXCLUDED.name,
           series = EXCLUDED.series,
           isin = EXCLUDED.isin,
           listing_date = EXCLUDED.listing_date,
           paid_up_value = EXCLUDED.paid_up_value,
           market_lot = EXCLUDED.market_lot,
           face_value = EXCLUDED.face_value,
           source = EXCLUDED.source,
           fetched_at = NOW(),
           active = TRUE`,
        params,
      );
    }
    await this.db.query(
      'UPDATE nse_universe SET active = FALSE WHERE symbol <> ALL($1::text[])',
      [symbols],
    );
    return true;
  }

  async refresh() {
    if (this._refreshing) return this._refreshing;
    this._refreshing = (async () => {
      const startedAt = this.now();
      let fetched;
      try {
        fetched = await this._fetchRows();
        const stamp = new Date(this.now()).toISOString();
        const payload = this._payload(fetched.rows, fetched.source, stamp);
        try {
          await this._persist(fetched.rows, fetched.source);
        } catch (e) {
          console.warn('[Universe] NSE universe persist failed:', e.message);
        }
        this._cache = { at: this.now(), payload };
        this.lastRefresh = {
          ok: true,
          total: payload.total,
          source: payload.source,
          refreshedAt: payload.refreshedAt,
          url: fetched.url,
          durationMs: Math.max(0, this.now() - startedAt),
        };
        console.log(`[Universe] Loaded ${payload.total} NSE equities from ${payload.source}`);
        return payload;
      } catch (e) {
        this.lastRefresh = {
          ok: false,
          error: e.message,
          durationMs: Math.max(0, this.now() - startedAt),
        };
        throw e;
      }
    })().finally(() => { this._refreshing = null; });
    return this._refreshing;
  }

  _startBackgroundRefresh() {
    if (this._refreshing) return;
    this.refresh().catch(e => console.warn('[Universe] Background refresh failed:', e.message));
  }

  async init() {
    if (this._cache) return;
    if (this.db) {
      try {
        const rows = await this._loadFromDb();
        if (rows && rows.length) {
          const latest = rows.reduce((max, r) => {
            const t = Date.parse(r.fetched_at);
            return Number.isFinite(t) && t > max ? t : max;
          }, 0);
          const refreshedAt = latest ? new Date(latest).toISOString() : null;
          const payload = this._payload(rows, rows[0].source || 'nse-equity-list', refreshedAt);
          this._cache = { at: this.now(), payload };
          const age = latest ? this.now() - latest : Infinity;
          if (age > this.cacheTtlMs) this._startBackgroundRefresh();
          return;
        }
      } catch (e) {
        console.warn('[Universe] DB load failed:', e.message);
      }
    }
    this._startBackgroundRefresh();
  }

  async getUniverse(opts = {}) {
    if (opts.refresh || opts.force) {
      if (!opts.allowFailure) return this.refresh();
      try { return await this.refresh(); } catch (e) {
        console.warn('[Universe] Refresh failed:', e.message);
      }
    }
    const now = this.now();
    if (this._cache && now - this._cache.at < this.cacheTtlMs) return this._cache.payload;

    if (this.db) {
      try {
        const rows = await this._loadFromDb();
        if (rows && rows.length) {
          const latest = rows.reduce((max, r) => {
            const t = Date.parse(r.fetched_at);
            return Number.isFinite(t) && t > max ? t : max;
          }, 0);
          const refreshedAt = latest ? new Date(latest).toISOString() : null;
          const payload = this._payload(rows, rows[0].source || 'nse-equity-list', refreshedAt);
          this._cache = { at: now, payload };
          const age = latest ? now - latest : Infinity;
          if (age > this.cacheTtlMs) this._startBackgroundRefresh();
          return payload;
        }
      } catch (e) {
        console.warn('[Universe] DB load failed:', e.message);
      }
    }

    try {
      return await this.refresh();
    } catch (e) {
      console.warn('[Universe] Using static fallback:', e.message);
      if (!this._cache) this._cache = { at: now, payload: this._staticFallback() };
      return this._cache.payload;
    }
  }

  startScheduler() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      this._startBackgroundRefresh();
    }, this.cacheTtlMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  status() {
    const payload = this._cache?.payload;
    return {
      total: payload?.total || 0,
      source: payload?.source || null,
      refreshedAt: payload?.refreshedAt || null,
      lastRefresh: this.lastRefresh,
      isRefreshing: !!this._refreshing,
    };
  }
}

module.exports = UniverseService;
module.exports.parseEquityListCsv = parseEquityListCsv;
module.exports.cleanBase = cleanBase;
