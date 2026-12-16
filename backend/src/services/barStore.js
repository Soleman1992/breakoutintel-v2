/**
 * barStore.js — local daily OHLCV store (symbol_bars)
 *
 * Reads are DB-first; Yahoo Finance remains the upstream source, filled by:
 *   - scripts/backfillBars.js          — one-time full backfill (1y)
 *   - services/barSync.js              — EOD catch-up job + /cron/bars
 *
 * Bars use the same shape as MarketDataService: { t (ms), o, h, l, c, v }.
 * Symbols are stored without the Yahoo suffix (RELIANCE, not RELIANCE.NS).
 * Every method fails soft: no DB / missing table → caller falls back to Yahoo.
 */

'use strict';

class BarStore {
  constructor(db, opts = {}) {
    this.db = db || null;
    this.maxAgeDays = parseInt(
      opts.maxAgeDays ?? process.env.BAR_STORE_MAX_AGE_DAYS ?? '4', 10
    );
    this.lastWriteAt = null;
    this.lastWriteRows = 0;
    // Circuit breaker: a dead DB must not turn 1,000 scan reads into 1,000
    // failing queries. First failure pauses the store for 5 minutes; callers
    // fall back to Yahoo immediately.
    this._disabledUntil = 0;
  }

  _circuitOpen() {
    return this._disabledUntil > Date.now();
  }

  _tripCircuit() {
    this._disabledUntil = Date.now() + 5 * 60 * 1000;
  }

  isEnabled() {
    return !!this.db;
  }

  /** Latest bar timestamp the store may serve before callers should refresh. */
  maxAgeMs() {
    return this.maxAgeDays * 24 * 3600 * 1000;
  }

  _istDate(ms) {
    if (!Number.isFinite(ms)) return null;
    return new Date(ms + 19800000).toISOString().slice(0, 10); // UTC+5:30
  }

  /**
   * Daily bars for a symbol, oldest → newest.
   * @returns {Array|null} null when the store is unavailable or has no rows.
   */
  async getDaily(symbol, limit = 260) {
    if (!this.db || !symbol || this._circuitOpen()) return null;
    try {
      const { rows } = await this.db.query(
        `SELECT to_char(trade_date, 'YYYY-MM-DD') AS d,
                open, high, low, close, volume
           FROM symbol_bars
          WHERE symbol = $1
          ORDER BY trade_date DESC
          LIMIT $2`,
        [symbol.replace(/\.NS$/i, '').toUpperCase(), Math.max(1, Math.min(limit, 1000))]
      );
      if (!rows.length) return null;
      return rows.reverse().map(r => ({
        t: Date.parse(r.d + 'T00:00:00Z'),
        o: Number(r.open),
        h: Number(r.high),
        l: Number(r.low),
        c: Number(r.close),
        v: Number(r.volume) || 0,
      }));
    } catch (e) {
      this._tripCircuit();
      console.warn('[BarStore] getDaily failed:', e.message);
      return null;
    }
  }

  /**
   * Bulk daily bars for many symbols, oldest -> newest, capped per symbol.
   * Returns a Map<SYMBOL, bars[]>; symbols without rows are omitted.
   * Fails soft (empty Map) like getDaily.
   */
  async getDailyMany(symbols, limit = 300) {
    const empty = new Map();
    if (!this.db || !Array.isArray(symbols) || this._circuitOpen()) return empty;
    const cleaned = [...new Set(
      symbols
        .map(s => String(s || '').replace(/\.NS$/i, '').toUpperCase())
        .filter(Boolean)
    )];
    if (!cleaned.length) return empty;
    const cap = Math.max(1, Math.min(Number(limit) || 300, 1000));
    try {
      const { rows } = await this.db.query(
        `SELECT symbol,
                to_char(trade_date, 'YYYY-MM-DD') AS d,
                open, high, low, close, volume
           FROM (
             SELECT symbol, trade_date, open, high, low, close, volume,
                    ROW_NUMBER() OVER (PARTITION BY symbol ORDER BY trade_date DESC) AS rn
               FROM symbol_bars
              WHERE symbol = ANY($1::text[])
           ) ranked
          WHERE rn <= $2
          ORDER BY symbol, trade_date ASC`,
        [cleaned, cap]
      );
      const map = new Map();
      for (const r of rows) {
        const bars = map.get(r.symbol) || [];
        bars.push({
          t: Date.parse(r.d + 'T00:00:00Z'),
          o: Number(r.open),
          h: Number(r.high),
          l: Number(r.low),
          c: Number(r.close),
          v: Number(r.volume) || 0,
        });
        map.set(r.symbol, bars);
      }
      return map;
    } catch (e) {
      this._tripCircuit();
      console.warn('[BarStore] getDailyMany failed:', e.message);
      return empty;
    }
  }

  /**
   * Upsert bars for one symbol. Bars must have finite o/h/l/c.
   * @returns {number} number of rows sent to the database
   */
  async upsertDaily(symbol, bars, source = 'yahoo') {
    if (!this.db || !symbol || this._circuitOpen() || !Array.isArray(bars) || !bars.length) return 0;
    const clean = symbol.replace(/\.NS$/i, '').toUpperCase();
    if (!clean) return 0;

    const byDate = new Map();
    for (const b of bars) {
      if (!b || !Number.isFinite(b.t)) continue;
      const o = Number(b.o), h = Number(b.h), l = Number(b.l), c = Number(b.c);
      if (![o, h, l, c].every(Number.isFinite) || c <= 0) continue;
      const d = this._istDate(b.t);
      if (!d) continue;
      byDate.set(d, { d, o, h, l, c, v: Number.isFinite(Number(b.v)) ? Math.max(0, Math.trunc(Number(b.v))) : 0 });
    }
    const rows = [...byDate.values()];
    if (!rows.length) return 0;

    const CHUNK = 200;
    let written = 0;
    try {
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const params = [];
        const values = chunk.map((r, idx) => {
          const base = idx * 8;
          params.push(clean, r.d, r.o, r.h, r.l, r.c, r.v, source);
          return `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8})`;
        });
        await this.db.query(
          `INSERT INTO symbol_bars
             (symbol, trade_date, open, high, low, close, volume, source)
           VALUES ${values.join(',')}
           ON CONFLICT (symbol, trade_date) DO UPDATE SET
             open       = EXCLUDED.open,
             high       = EXCLUDED.high,
             low        = EXCLUDED.low,
             close      = EXCLUDED.close,
             volume     = EXCLUDED.volume,
             source     = EXCLUDED.source,
             updated_at = NOW()`,
          params
        );
        written += chunk.length;
      }
      this.lastWriteAt = Date.now();
      this.lastWriteRows = written;
      return written;
    } catch (e) {
      this._tripCircuit();
      console.warn(`[BarStore] upsert failed for ${clean}:`, e.message);
      return 0;
    }
  }

  /** Coverage/freshness summary for health and operational checks. */
  async freshness() {
    if (!this.db) return { ok: false, error: 'database_not_configured' };
    try {
      const { rows } = await this.db.query(
        `SELECT to_char(MAX(trade_date), 'YYYY-MM-DD') AS latest,
                COUNT(DISTINCT symbol)::int AS symbols,
                COUNT(*)::int AS bars
           FROM symbol_bars`
      );
      const latest = rows[0]?.latest || null;
      return {
        ok: true,
        latest,
        ageDays: latest
          ? Math.floor((Date.now() - Date.parse(latest + 'T00:00:00Z')) / 86400000)
          : null,
        symbols: rows[0]?.symbols || 0,
        bars: rows[0]?.bars || 0,
        maxAgeDays: this.maxAgeDays,
        lastWriteAt: this.lastWriteAt,
      };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
}

module.exports = BarStore;
