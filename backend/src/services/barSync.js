/**
 * barSync.js — keeps symbol_bars current
 *
 * Jobs:
 *   - in-process EOD refresh (weekdays after 16:45 IST, best-effort on Render)
 *   - POST /cron/bars — authenticated external trigger for when the process slept
 *
 * Safety:
 *   - Postgres advisory lock — only one instance refreshes at a time
 *   - idempotent upserts (symbol_bars PK)
 *   - only REAL Yahoo bars are written; failures are counted, never fabricate
 */

'use strict';

const BarStore = require('./barStore');
const { UNIVERSE } = require('./universe');

const ADVISORY_LOCK_KEY = 74150215;   // arbitrary, unique to bar sync
const IST_OFFSET_MS = 5.5 * 3600 * 1000;

class BarSync {
  constructor(db, market, opts = {}) {
    this.db = db;
    this.market = market;
    this.universeService = opts.universeService || null;
    this.onRefresh = typeof opts.onRefresh === 'function' ? opts.onRefresh : null;
    this.bars = new BarStore(db);
    this.isRunning = false;
    this.lastRunAt = null;
    this.lastRun = null;
    this.lastEodDateIst = null;
    this.timer = null;
    this.batchSize = Math.max(1, parseInt(opts.batchSize ?? process.env.BAR_SYNC_BATCH ?? '5', 10));
    this.delayMs = Math.max(0, parseInt(opts.delayMs ?? process.env.BAR_SYNC_DELAY_MS ?? '600', 10));
  }

  async _getSymbols() {
    if (this.universeService && typeof this.universeService.getUniverse === 'function') {
      try {
        const u = await this.universeService.getUniverse();
        if (u && Array.isArray(u.entries)) {
          return u.entries.map(e => String(e.sym || '').replace(/\.NS$/i, '').toUpperCase()).filter(Boolean);
        }
      } catch (e) {
        console.warn('[BarSync] universe service failed, using static fallback:', e.message);
      }
    }
    return this._defaultSymbols();
  }

  _defaultSymbols() {
    const seen = new Set();
    const out = [];
    for (const s of UNIVERSE) {
      const bare = s.sym.replace(/\.NS$/i, '').toUpperCase();
      if (!bare || seen.has(bare)) continue;
      seen.add(bare);
      out.push(bare);
    }
    return out;
  }

  async _acquireLock() {
    const { rows } = await this.db.query('SELECT pg_try_advisory_lock($1) AS locked', [ADVISORY_LOCK_KEY]);
    return !!(rows[0] && rows[0].locked);
  }

  async _releaseLock() {
    try { await this.db.query('SELECT pg_advisory_unlock($1)', [ADVISORY_LOCK_KEY]); } catch { /* ignore */ }
  }

  /**
   * Refresh daily bars. Default: latest month for the whole universe.
   * @param {Object} opts { symbols, range, limit }
   * @returns {Object} summary — never throws
   */
  async refresh(opts = {}) {
    if (!this.db || !this.market) {
      return { ok: false, error: 'bar store not configured' };
    }
    if (this.isRunning) return { ok: false, error: 'refresh already running' };
    this.isRunning = true;
    const started = Date.now();

    let locked = false;
    const stats = { symbols: 0, updated: 0, empty: 0, failed: 0, rows: 0 };

    try {
      locked = await this._acquireLock();
      if (!locked) {
        return { ok: true, skipped: true, reason: 'another instance holds the lock' };
      }

      let symbols = Array.isArray(opts.symbols) && opts.symbols.length
        ? opts.symbols.map(s => String(s).replace(/\.NS$/i, '').toUpperCase())
        : await this._getSymbols();
      symbols = [...new Set(symbols)];

      const limit = parseInt(opts.limit ?? process.env.BAR_SYNC_LIMIT ?? '0', 10);
      if (limit > 0) symbols = symbols.slice(0, limit);

      const range = opts.range || process.env.BAR_SYNC_RANGE || '1mo';
      const CONCURRENCY = this.batchSize;
      const DELAY_MS = this.delayMs;

      for (let i = 0; i < symbols.length; i += CONCURRENCY) {
        const batch = symbols.slice(i, i + CONCURRENCY);
        const fetched = await Promise.allSettled(
          batch.map(sym => this.market._fetchYahooOHLCV(`${sym}.NS`, '1d', range))
        );

        for (let j = 0; j < batch.length; j++) {
          const sym = batch[j];
          stats.symbols++;
          const res = fetched[j];
          if (res.status !== 'fulfilled' || !Array.isArray(res.value) || !res.value.length) {
            stats.empty++;
            continue;
          }
          const written = await this.bars.upsertDaily(sym, res.value, 'yahoo');
          if (written > 0) {
            stats.updated++;
            stats.rows += written;
          } else {
            stats.failed++;
          }
        }

        if (i + CONCURRENCY < symbols.length && DELAY_MS > 0) {
          await new Promise(r => setTimeout(r, DELAY_MS));
        }
      }

      this.lastRunAt = Date.now();
      this.lastRun = {
        ok: true,
        range,
        ...stats,
        durationMs: this.lastRunAt - started,
        completedAt: new Date().toISOString(),
      };
      console.log(`[BarSync] Refreshed ${stats.updated}/${stats.symbols} symbols ` +
        `(${stats.rows} rows, ${stats.empty} empty, ${stats.failed} failed) in ` +
        `${Math.round((stats.durationMs ?? this.lastRun.durationMs) / 1000)}s`);
      if (this.onRefresh) {
        try { this.onRefresh(this.lastRun); } catch (e) { console.warn('[BarSync] onRefresh failed:', e.message); }
      }
      return this.lastRun;
    } catch (e) {
      this.lastRun = { ok: false, error: e.message, ...stats, at: new Date().toISOString() };
      console.warn('[BarSync] Refresh failed:', e.message);
      return this.lastRun;
    } finally {
      if (locked) await this._releaseLock();
      this.isRunning = false;
    }
  }

  status() {
    return {
      enabled: true,
      isRunning: this.isRunning,
      lastRunAt: this.lastRunAt,
      lastRun: this.lastRun,
      schedule: 'weekdays after 16:45 IST (best-effort) + POST /cron/bars',
    };
  }

  /** In-process scheduler; Render free tier sleeps, so /cron/bars is the backup. */
  startScheduler() {
    if (this.timer) return;
    const TICK_MS = 10 * 60 * 1000;
    this.timer = setInterval(async () => {
      try {
        const nowIST = new Date(Date.now() + IST_OFFSET_MS);
        const day = nowIST.getUTCDay();
        const mins = nowIST.getUTCHours() * 60 + nowIST.getUTCMinutes();
        const today = nowIST.toISOString().slice(0, 10);
        if (day < 1 || day > 5) return;             // weekdays only
        if (mins < 16 * 60 + 45) return;            // after market + buffer
        if (this.lastEodDateIst === today) return;  // already refreshed today
        this.lastEodDateIst = today;
        await this.refresh();
      } catch (e) {
        console.warn('[BarSync] Scheduler tick failed:', e.message);
      }
    }, TICK_MS);
    console.log('[BarSync] EOD scheduler started (weekdays 16:45 IST)');
  }
}

module.exports = BarSync;
