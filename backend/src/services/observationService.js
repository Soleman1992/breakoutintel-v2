/**
 * observationService.js — manual stock observation tracker.
 *
 * A user adds any stock (from a scanner match or by typing any NSE symbol).
 * At add time the current close and previous close are captured from the
 * stored daily bar store (or a live Yahoo fetch / cached Screener snapshot
 * when bars are unavailable). Each observation is tracked for up to 30 days,
 * with a 15-day primary window, and returns are derived from stored daily
 * bars: latest day move, total return from entry, 1-week and 15-day
 * milestones, plus max/min excursions since entry.
 *
 * Rows live in stock_observations (migration 019). No table → service errors
 * with code NO_DB; the route layer maps that to 503.
 */

'use strict';

const { UNIVERSE } = require('./universe');

const DAY_MS = 86400000;
const IST_OFFSET_MS = 19800000;

function baseSymbol(sym) {
  return String(sym || '').trim().toUpperCase().replace(/\.NS$/i, '');
}

function isValidSymbol(sym) {
  return /^[A-Z0-9&._-]{1,24}$/.test(sym);
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  const n = numOrNull(v);
  return n == null ? null : Math.round(n * 100) / 100;
}

function cleanText(v, maxLen) {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function istDate(ms) {
  return new Date(Number(ms) + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function utcDate(ms) {
  return new Date(Number(ms)).toISOString().slice(0, 10);
}

// pg parses SQL DATE columns as local-midnight Date objects; read them back
// with local getters so the calendar date never shifts with server timezone.
function localYmd(d) {
  const dt = d instanceof Date ? d : new Date(d);
  if (!Number.isFinite(dt.getTime())) return null;
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function normalizeYahooSector(yahoo) {
  const sector = yahoo && yahoo.sector ? String(yahoo.sector).trim() : '';
  const industry = yahoo && yahoo.industry ? String(yahoo.industry).trim() : '';
  if (!sector && !industry) return { sector: null, industry: null };
  const hay = `${sector} ${industry}`.toLowerCase();
  let normalized = sector || industry;
  if (/insurance/.test(hay)) normalized = 'Insurance';
  else if (/housing finance|mortgage/.test(hay)) normalized = 'Housing Finance';
  else if (/\bbank(s|ing)?\b/.test(hay)) normalized = 'Banking';
  else if (/credit services|consumer finance|financial conglomerates|microfinance|nbfc|non[- ]bank|leasing/.test(hay)) normalized = 'NBFC';
  else if (sector === 'Utilities' || /power|electric utilities|renewable/.test(hay)) normalized = 'Power';
  return { sector: normalized, industry: industry || sector };
}

function err(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

class ObservationService {
  constructor(opts = {}) {
    this.db = opts.db || null;
    this.market = opts.market || null;
    this.barStore = opts.barStore || this.market?.barStore || null;
    this.fundamentals = opts.fundamentals || null;
    this.universeService = opts.universeService || null;
    this.now = opts.now || (() => Date.now());
    this.trackingDays = 15;
    this.maxDays = 30;
    this._universeCache = null;
  }

  _requireDb() {
    if (!this.db) throw err('NO_DB', 'Database not configured — observations need PostgreSQL');
  }

  async _universeEntries() {
    const now = this.now();
    if (this._universeCache && now - this._universeCache.at < 60 * 1000) {
      return this._universeCache.entries;
    }
    let entries = [];
    if (this.universeService && typeof this.universeService.getUniverse === 'function') {
      try {
        const u = await this.universeService.getUniverse();
        if (u && Array.isArray(u.entries) && u.entries.length) entries = u.entries;
      } catch (e) {
        console.warn('[Observations] universe load failed, using static fallback:', e.message);
      }
    }
    if (!entries.length) entries = UNIVERSE;
    this._universeCache = { at: now, entries };
    return entries;
  }

  async searchSymbols(q, limit = 8) {
    const query = String(q || '').trim().toLowerCase();
    if (!query) return [];
    const entries = await this._universeEntries();
    const cap = Math.max(1, Math.min(Number(limit) || 8, 20));
    const exact = [];
    const starts = [];
    const contains = [];
    const seen = new Set();
    for (const e of entries) {
      if (!e || !e.sym) continue;
      const symbol = baseSymbol(e.sym);
      if (!symbol || seen.has(symbol)) continue;
      const name = e.name ? String(e.name).trim() : symbol;
      const symL = symbol.toLowerCase();
      const nameL = name.toLowerCase();
      const item = { symbol, name };
      if (symL === query || nameL === query) {
        seen.add(symbol);
        exact.push(item);
      } else if (symL.startsWith(query) || nameL.startsWith(query)) {
        seen.add(symbol);
        starts.push(item);
      } else if (symL.includes(query) || nameL.includes(query)) {
        seen.add(symbol);
        contains.push(item);
      }
    }
    return [...exact, ...starts, ...contains].slice(0, cap);
  }

  async resolveSymbol(raw) {
    const s = cleanText(raw, 120);
    if (!s) return null;
    if (!/\s/.test(s)) {
      const direct = baseSymbol(s);
      return isValidSymbol(direct) ? direct : null;
    }
    const q = s.toLowerCase();
    const entries = await this._universeEntries();
    const exact = entries.find(e => e && String(e.name || '').trim().toLowerCase() === q);
    if (exact) return baseSymbol(exact.sym);
    const matches = entries.filter(e => e && e.sym && String(e.name || '').toLowerCase().includes(q));
    if (matches.length === 1) return baseSymbol(matches[0].sym);
    return null;
  }

  _barsStale(bars) {
    if (!Array.isArray(bars) || !bars.length) return true;
    const last = bars[bars.length - 1];
    const t = Number(last && last.t);
    if (!Number.isFinite(t)) return true;
    const maxAgeDays = Number(this.barStore?.maxAgeDays) > 0 ? Number(this.barStore.maxAgeDays) : 4;
    return this.now() - t > maxAgeDays * DAY_MS;
  }

  async _loadStoredBars(base, limit = 3) {
    if (!this.barStore || typeof this.barStore.getDaily !== 'function') return null;
    try {
      return await this.barStore.getDaily(base, limit);
    } catch (e) {
      return null;
    }
  }

  async _fetchLiveBars(base) {
    if (!this.market || typeof this.market._fetchYahooOHLCV !== 'function') return null;
    try {
      const fetched = await this.market._fetchYahooOHLCV(`${base}.NS`, '1d', '1mo');
      if (!Array.isArray(fetched) || !fetched.length) return null;
      if (this.barStore && typeof this.barStore.upsertDaily === 'function') {
        try { await this.barStore.upsertDaily(base, fetched, 'yahoo'); } catch (e) { /* soft */ }
      }
      return fetched;
    } catch (e) {
      console.warn(`[Observations] live price fetch failed for ${base}:`, e.message);
      return null;
    }
  }

  _snapshotFromBars(rawBars) {
    const bars = (Array.isArray(rawBars) ? rawBars : [])
      .map(b => ({
        t: Number(b && b.t),
        c: Number(b && b.c),
      }))
      .filter(b => Number.isFinite(b.t) && Number.isFinite(b.c) && b.c > 0)
      .sort((a, b) => a.t - b.t);
    if (!bars.length) return null;
    const last = bars[bars.length - 1];
    const prev = bars.length > 1 ? bars[bars.length - 2] : null;
    const entryPrice = round2(last.c);
    const prevClose = prev ? round2(prev.c) : null;
    const entryChangePct = prevClose != null && prevClose > 0
      ? round2(((last.c - prev.c) / prev.c) * 100)
      : null;
    return {
      entryPrice,
      prevClose,
      entryDate: istDate(last.t),
      entryChangePct,
      priceSource: 'bar',
    };
  }

  async _capture(base, opts = {}) {
    const force = opts.force === true;
    let bars = await this._loadStoredBars(base, 3);
    const needFetch = force || !bars || !bars.length || this._barsStale(bars);
    if (needFetch) {
      const live = await this._fetchLiveBars(base);
      if (live && live.length) bars = live;
    }
    const snap = this._snapshotFromBars(bars);
    if (snap) return snap;

    if (this.fundamentals && typeof this.fundamentals.getCachedMany === 'function') {
      try {
        const map = await this.fundamentals.getCachedMany([base]);
        const row = map && map.get(base);
        const built = row && typeof this.fundamentals.factsFromRow === 'function'
          ? this.fundamentals.factsFromRow(row)
          : null;
        const price = round2(built?.facts?.currentPrice);
        if (price != null && price > 0) {
          const fetchedMs = built.fetchedAt ? Date.parse(built.fetchedAt) : NaN;
          return {
            entryPrice: price,
            prevClose: null,
            entryDate: utcDate(Number.isFinite(fetchedMs) ? fetchedMs : this.now()),
            entryChangePct: null,
            priceSource: 'screener',
          };
        }
      } catch (e) {
        console.warn(`[Observations] fundamentals fallback failed for ${base}:`, e.message);
      }
    }
    return null;
  }

  async _resolveMeta(symbol) {
    const out = { name: null, sector: null };
    const entries = await this._universeEntries();
    const entry = entries.find(e => e && baseSymbol(e.sym) === symbol);
    if (entry) {
      if (entry.name) out.name = cleanText(entry.name, 200);
      if (entry.sector) out.sector = cleanText(entry.sector, 120);
    }
    const needsName = !out.name || out.name === symbol;
    if ((needsName || !out.sector) && this.fundamentals && typeof this.fundamentals.getCachedMany === 'function') {
      try {
        const map = await this.fundamentals.getCachedMany([symbol]);
        const row = map && map.get(symbol);
        const built = row && typeof this.fundamentals.factsFromRow === 'function'
          ? this.fundamentals.factsFromRow(row)
          : null;
        if (built) {
          if (needsName && built.name) out.name = cleanText(built.name, 200);
          if (!out.sector && built.yahoo) {
            const norm = normalizeYahooSector(built.yahoo);
            out.sector = cleanText(norm.sector || norm.industry, 120);
          }
        }
      } catch (e) { /* soft */ }
    }
    return out;
  }

  async _barsFor(symbols) {
    if (!this.barStore || typeof this.barStore.getDailyMany !== 'function' || !symbols.length) return new Map();
    try {
      return await this.barStore.getDailyMany(symbols, 60);
    } catch (e) {
      console.warn('[Observations] bars read failed:', e.message);
      return new Map();
    }
  }

  async _getActiveRow(symbol) {
    const nowIso = new Date(this.now()).toISOString();
    const { rows } = await this.db.query(
      `SELECT * FROM stock_observations
        WHERE symbol = $1 AND removed_at IS NULL AND expires_at > $2::timestamptz
        LIMIT 1`,
      [symbol, nowIso]
    );
    return rows.length ? rows[0] : null;
  }

  async add(input = {}) {
    this._requireDb();
    const symbol = await this.resolveSymbol(input.symbol);
    if (!symbol) throw err('BAD_SYMBOL', 'Unknown or invalid symbol — type an NSE symbol like TCS or a company name');

    const now = this.now();
    const nowIso = new Date(now).toISOString();
    await this.db.query(
      `UPDATE stock_observations SET removed_at = expires_at
        WHERE symbol = $1 AND removed_at IS NULL AND expires_at <= $2::timestamptz`,
      [symbol, nowIso]
    );

    const existing = await this._getActiveRow(symbol);
    if (existing) {
      const barsMap = await this._barsFor([symbol]);
      return { item: this._buildItem(existing, barsMap, now), already: true };
    }

    const cap = await this._capture(symbol, { force: true });
    if (!cap || cap.entryPrice == null) {
      throw err('NO_PRICE', `No price data available for ${symbol} — check the symbol or try again later`);
    }
    const meta = await this._resolveMeta(symbol);
    const name = cleanText(input.name, 200) || meta.name || symbol;
    const sector = cleanText(input.sector, 120) || meta.sector || null;
    const source = cleanText(input.source, 80) || 'manual';
    const sourceLabel = cleanText(input.sourceLabel, 160) || (source === 'manual' ? 'Manual add' : source);
    const note = cleanText(input.note, 500);
    const expiresIso = new Date(now + this.maxDays * DAY_MS).toISOString();

    let row;
    try {
      const ins = await this.db.query(
        `INSERT INTO stock_observations
           (symbol, name, sector, source, source_label, note, added_at, entry_date,
            entry_price, prev_close, entry_change_pct, price_source,
            tracking_days, max_days, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::date,$9,$10,$11,$12,$13,$14,$15::timestamptz)
         RETURNING id, symbol, name, sector, source, source_label, note, added_at,
                   to_char(entry_date, 'YYYY-MM-DD') AS entry_date,
                   entry_price, prev_close, entry_change_pct, price_source,
                   tracking_days, max_days, expires_at`,
        [
          symbol, name, sector, source, sourceLabel, note, nowIso, cap.entryDate,
          cap.entryPrice, cap.prevClose, cap.entryChangePct, cap.priceSource,
          this.trackingDays, this.maxDays, expiresIso,
        ]
      );
      row = ins.rows[0];
    } catch (e) {
      if (e && e.code === '23505') {
        const again = await this._getActiveRow(symbol);
        if (again) {
          const barsMap = await this._barsFor([symbol]);
          return { item: this._buildItem(again, barsMap, now), already: true };
        }
      }
      throw e;
    }

    const barsMap = await this._barsFor([symbol]);
    return { item: this._buildItem(row, barsMap, now), already: false };
  }

  async remove(id) {
    this._requireDb();
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) throw err('BAD_ID', 'Invalid observation id');
    const nowIso = new Date(this.now()).toISOString();
    const { rows } = await this.db.query(
      `UPDATE stock_observations SET removed_at = $2::timestamptz
        WHERE id = $1 AND removed_at IS NULL
        RETURNING id, symbol`,
      [n, nowIso]
    );
    if (!rows.length) return null;
    return { id: rows[0].id, symbol: rows[0].symbol };
  }

  async _refreshActiveBars(now) {
    const stats = { attempted: 0, refreshed: 0, failed: 0 };
    if (!this.market || typeof this.market._fetchYahooOHLCV !== 'function') return stats;
    const { rows } = await this.db.query(
      `SELECT DISTINCT symbol FROM stock_observations
        WHERE removed_at IS NULL AND expires_at > $1::timestamptz`,
      [new Date(now).toISOString()]
    );
    const symbols = rows.map(r => r.symbol).filter(Boolean).slice(0, 100);
    stats.attempted = symbols.length;
    for (let i = 0; i < symbols.length; i += 4) {
      const batch = symbols.slice(i, i + 4);
      const res = await Promise.allSettled(
        batch.map(sym => this.market._fetchYahooOHLCV(`${sym}.NS`, '1d', '1mo'))
      );
      for (let j = 0; j < batch.length; j++) {
        const r = res[j];
        if (r.status === 'fulfilled' && Array.isArray(r.value) && r.value.length) {
          if (this.barStore && typeof this.barStore.upsertDaily === 'function') {
            try {
              const written = await this.barStore.upsertDaily(batch[j], r.value, 'yahoo');
              if (written > 0) stats.refreshed++; else stats.failed++;
            } catch (e) { stats.failed++; }
          } else {
            stats.refreshed++;
          }
        } else {
          stats.failed++;
        }
      }
    }
    return stats;
  }

  async list(opts = {}) {
    this._requireDb();
    const now = this.now();
    const nowIso = new Date(now).toISOString();
    let refresh = null;
    if (opts.refresh) refresh = await this._refreshActiveBars(now);

    const { rows } = await this.db.query(
      `SELECT id, symbol, name, sector, source, source_label, note,
              added_at, to_char(entry_date, 'YYYY-MM-DD') AS entry_date,
              entry_price, prev_close, entry_change_pct, price_source,
              tracking_days, max_days, expires_at
         FROM stock_observations
        WHERE removed_at IS NULL AND expires_at > $1::timestamptz
        ORDER BY added_at DESC, id DESC`,
      [nowIso]
    );
    const symbols = [...new Set(rows.map(r => r.symbol).filter(Boolean))];
    const barsMap = await this._barsFor(symbols);
    const items = rows.map(r => this._buildItem(r, barsMap, now));

    return {
      generatedAt: nowIso,
      trackingDays: this.trackingDays,
      maxDays: this.maxDays,
      refresh,
      summary: this._summarize(items),
      bySource: this._bySource(items),
      items,
    };
  }

  _summarize(items) {
    const totals = items.map(i => i.totalReturnPct).filter(v => typeof v === 'number');
    const sorted = totals.slice().sort((a, b) => a - b);
    let median = null;
    if (sorted.length) {
      median = sorted.length % 2
        ? round2(sorted[(sorted.length - 1) / 2])
        : round2((sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2);
    }
    const days = items.map(i => i.dayChangePct).filter(v => typeof v === 'number');
    return {
      active: items.length,
      inPrimaryWindow: items.filter(i => i.phase === 'primary').length,
      inExtendedWindow: items.filter(i => i.phase === 'extended').length,
      withPrice: items.filter(i => i.currentPrice != null).length,
      avgTotalReturnPct: totals.length ? round2(totals.reduce((a, b) => a + b, 0) / totals.length) : null,
      medianTotalReturnPct: median,
      winRatePct: totals.length ? Math.round((totals.filter(v => v > 0).length / totals.length) * 1000) / 10 : null,
      avgDayChangePct: days.length ? round2(days.reduce((a, b) => a + b, 0) / days.length) : null,
    };
  }

  _bySource(items) {
    const groups = new Map();
    for (const it of items) {
      const key = it.source || 'manual';
      let g = groups.get(key);
      if (!g) {
        g = { source: key, sourceLabel: it.sourceLabel || key, count: 0, returns: [] };
        groups.set(key, g);
      }
      g.count++;
      if (typeof it.totalReturnPct === 'number') g.returns.push(it.totalReturnPct);
    }
    return [...groups.values()]
      .map(g => {
        const rets = g.returns;
        return {
          source: g.source,
          sourceLabel: g.sourceLabel,
          count: g.count,
          withPrice: rets.length,
          avgTotalReturnPct: rets.length ? round2(rets.reduce((a, b) => a + b, 0) / rets.length) : null,
          winRatePct: rets.length ? Math.round((rets.filter(v => v > 0).length / rets.length) * 1000) / 10 : null,
        };
      })
      .sort((a, b) => b.count - a.count || String(a.source).localeCompare(String(b.source)));
  }

  _buildItem(row, barsMap, now = this.now()) {
    const symbol = String(row.symbol || '').toUpperCase();
    const entryPrice = numOrNull(row.entry_price);
    const prevClose = numOrNull(row.prev_close);
    const entryDate = typeof row.entry_date === 'string'
      ? row.entry_date.slice(0, 10)
      : localYmd(row.entry_date);

    const addedAtMs = row.added_at instanceof Date ? row.added_at.getTime() : Date.parse(row.added_at);
    const expiresAtMs = row.expires_at instanceof Date ? row.expires_at.getTime() : Date.parse(row.expires_at);
    const addedAt = Number.isFinite(addedAtMs) ? new Date(addedAtMs).toISOString() : null;
    const expiresAt = Number.isFinite(expiresAtMs) ? new Date(expiresAtMs).toISOString() : null;

    const rawBars = (barsMap && barsMap.get(symbol)) || [];
    const barsByDate = new Map();
    for (const b of rawBars) {
      const t = Number(b && b.t);
      const c = Number(b && b.c);
      if (!Number.isFinite(t) || !Number.isFinite(c) || c <= 0) continue;
      barsByDate.set(istDate(t), c);
    }
    const bars = [...barsByDate.entries()]
      .map(([date, close]) => ({ date, close }))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

    const latest = bars.length ? bars[bars.length - 1] : null;
    const prevBar = bars.length > 1 ? bars[bars.length - 2] : null;
    const daysTracked = Number.isFinite(addedAtMs) ? Math.max(0, Math.floor((now - addedAtMs) / DAY_MS)) : 0;
    const daysLeft = Number.isFinite(expiresAtMs) ? Math.max(0, Math.ceil((expiresAtMs - now) / DAY_MS)) : null;
    const trackingDays = Number(row.tracking_days) || this.trackingDays;
    const maxDays = Number(row.max_days) || this.maxDays;

    const currentPrice = latest ? round2(latest.close) : null;
    const currentDate = latest ? latest.date : null;
    const dayChangePct = latest && prevBar && prevBar.close > 0
      ? round2(((latest.close - prevBar.close) / prevBar.close) * 100)
      : null;
    const totalReturnPct = currentPrice != null && entryPrice != null && entryPrice > 0
      ? round2(((currentPrice - entryPrice) / entryPrice) * 100)
      : null;
    const totalReturnAbs = currentPrice != null && entryPrice != null
      ? round2(currentPrice - entryPrice)
      : null;

    const history = [];
    if (entryPrice != null && entryDate) history.push({ date: entryDate, close: round2(entryPrice), pct: 0 });
    for (const b of bars) {
      if (!entryDate || b.date <= entryDate) continue;
      history.push({
        date: b.date,
        close: round2(b.close),
        pct: entryPrice != null && entryPrice > 0
          ? round2(((b.close - entryPrice) / entryPrice) * 100)
          : null,
      });
    }

    let maxReturnPct = history.length ? 0 : null;
    let minReturnPct = history.length ? 0 : null;
    for (const h of history) {
      if (typeof h.pct !== 'number') continue;
      if (h.pct > maxReturnPct) maxReturnPct = h.pct;
      if (h.pct < minReturnPct) minReturnPct = h.pct;
    }

    const milestone = (calendarDays) => {
      if (daysTracked < calendarDays) return null;
      if (entryPrice == null || entryPrice <= 0 || !entryDate) return null;
      const entryMs = Date.parse(`${entryDate}T00:00:00Z`);
      if (!Number.isFinite(entryMs)) return null;
      const targetDate = utcDate(entryMs + calendarDays * DAY_MS);
      let pick = null;
      for (const b of bars) {
        if (b.date > entryDate && b.date <= targetDate) pick = b;
      }
      if (!pick) return null;
      return round2(((pick.close - entryPrice) / entryPrice) * 100);
    };

    const barsHeld = bars.filter(b => entryDate && b.date > entryDate).length;

    return {
      id: row.id,
      symbol,
      name: row.name || symbol,
      sector: row.sector || null,
      source: row.source || 'manual',
      sourceLabel: row.source_label || row.source || 'Manual add',
      note: row.note || null,
      addedAt,
      entryDate,
      entryPrice,
      prevClose,
      entryChangePct: round2(row.entry_change_pct),
      priceSource: row.price_source || 'bar',
      trackingDays,
      maxDays,
      expiresAt,
      daysTracked,
      daysLeft,
      phase: daysTracked < trackingDays ? 'primary' : 'extended',
      currentPrice,
      currentDate,
      dayChangePct,
      totalReturnPct,
      totalReturnAbs,
      maxReturnPct,
      minReturnPct,
      return1WPct: milestone(7),
      return15DPct: milestone(15),
      barsHeld,
      history,
    };
  }
}

module.exports = ObservationService;
module.exports.baseSymbol = baseSymbol;
module.exports.isValidSymbol = isValidSymbol;
