/**
 * signalPerformance.js — Phase 4: do published signals actually work?
 *
 * Joins the persisted consensus ranking history (consensus_results, one row
 * per run/ticker) with the local OHLCV store (symbol_bars) to measure forward
 * outcomes at fixed trading-day horizons (1/5/10/20).
 *
 * Honesty rules:
 *   - Only accepted tiers (S/A/B/C) with a positive recorded price count.
 *   - Intraday + EOD runs would double-count the same setup, so each ticker
 *     contributes at most ONE signal per IST calendar day (the first).
 *   - A signal without enough forward bars is PENDING and excluded from
 *     win-rate/average calculations — never assumed flat or zero.
 *   - Returns are directional: a short signal's raw price fall is a gain.
 *   - Feature-flagged by SIGNAL_OUTCOMES_ENABLED; disabled = no invented data.
 */

'use strict';

const MAX_SIGNALS = 20000;

function enabled() {
  return String(process.env.SIGNAL_OUTCOMES_ENABLED || '').toLowerCase() === 'true';
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function normalizeTicker(t) {
  if (!t) return null;
  return String(t).trim().toUpperCase().replace(/\.(NS|BO)$/, '');
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Turn raw signal rows into directional outcomes + aggregate stats.
 * Exported for unit tests; pure (no DB, no env).
 *
 * @param {Array} rows — { ticker, tier, category, sector, direction, entry,
 *   signal_date, created_at, exit_close, exit_date, bars_available,
 *   max_high, min_low }
 * @param {number} horizon — trading days
 */
function summarizeSignals(rows, horizon) {
  const signals = rows.map(r => {
    const entry = Number(r.entry);
    const bars  = Number(r.bars_available) || 0;
    const dir   = String(r.direction || '').toLowerCase();
    const sign  = dir === 'short' ? -1 : 1;
    const exit  = r.exit_close != null ? Number(r.exit_close) : null;
    const maxH  = r.max_high != null ? Number(r.max_high) : null;
    const minL  = r.min_low  != null ? Number(r.min_low)  : null;

    let returnPct = null;
    if (exit != null && entry > 0) {
      returnPct = round2(sign * ((exit - entry) / entry) * 100);
    }

    let mfePct = null;
    let maePct = null;
    if (entry > 0) {
      if (maxH != null && minL != null) {
        mfePct = dir === 'short'
          ? round2(((entry - minL) / entry) * 100)
          : round2(((maxH - entry) / entry) * 100);
        maePct = dir === 'short'
          ? round2(((entry - maxH) / entry) * 100)
          : round2(((minL - entry) / entry) * 100);
      }
    }

    const completed = bars >= horizon && returnPct != null;
    return {
      ticker:       r.ticker,
      tier:         r.tier,
      category:     r.category,
      sector:       r.sector || null,
      direction:    dir || null,
      entry:        entry > 0 ? entry : null,
      signalDate:   r.signal_date || null,
      signalAt:     r.created_at ? new Date(r.created_at).toISOString() : null,
      exitClose:    exit,
      exitDate:     r.exit_date || null,
      barsAvailable: bars,
      returnPct,
      mfePct,
      maePct,
      status:       completed ? 'completed' : (bars > 0 ? 'pending' : 'no_bars'),
    };
  });

  function stats(list) {
    const done = list.filter(s => s.status === 'completed');
    if (!done.length) {
      return {
        n: 0, pending: list.length - done.length,
        winRate: null, avgReturnPct: null, medianReturnPct: null,
        avgWinPct: null, avgLossPct: null, bestPct: null, worstPct: null,
        avgMfePct: null, avgMaePct: null, profitFactor: null,
      };
    }
    const returns = done.map(s => s.returnPct);
    const wins    = returns.filter(v => v > 0);
    const losses  = returns.filter(v => v <= 0);
    const gains   = wins.reduce((a, b) => a + b, 0);
    const drawdown = Math.abs(losses.reduce((a, b) => a + b, 0));
    const mfes = done.map(s => s.mfePct).filter(v => v != null);
    const maes = done.map(s => s.maePct).filter(v => v != null);

    return {
      n: done.length,
      pending: list.length - done.length,
      winRate: round2((wins.length / done.length) * 100),
      avgReturnPct: round2(returns.reduce((a, b) => a + b, 0) / done.length),
      medianReturnPct: round2(median(returns)),
      avgWinPct: wins.length ? round2(gains / wins.length) : null,
      avgLossPct: losses.length ? round2(losses.reduce((a, b) => a + b, 0) / losses.length) : null,
      bestPct: round2(Math.max(...returns)),
      worstPct: round2(Math.min(...returns)),
      avgMfePct: mfes.length ? round2(mfes.reduce((a, b) => a + b, 0) / mfes.length) : null,
      avgMaePct: maes.length ? round2(maes.reduce((a, b) => a + b, 0) / maes.length) : null,
      profitFactor: drawdown > 0 ? round2(gains / drawdown) : null,
    };
  }

  function groupBy(keyFn) {
    const map = new Map();
    for (const s of signals) {
      const key = keyFn(s) || 'UNKNOWN';
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(s);
    }
    return [...map.entries()]
      .map(([key, list]) => ({ key, ...stats(list) }))
      .sort((a, b) => b.n - a.n);
  }

  return {
    signals,
    totals: stats(signals),
    byTier:     groupBy(s => s.tier),
    byCategory: groupBy(s => s.category),
    byDirection: groupBy(s => s.direction),
  };
}

/**
 * Query the DB and return the performance report.
 *
 * @param {object|null} db — pg Pool
 * @param {object} opts — { days=90, horizon=5, limit=100, ticker=null }
 */
async function getPerformance(db, opts = {}) {
  const days    = Math.min(Math.max(parseInt(opts.days    || '90', 10), 1), 365);
  const horizon = Math.min(Math.max(parseInt(opts.horizon || '5',  10), 1), 60);
  const limit   = Math.min(Math.max(parseInt(opts.limit   || '100', 10), 1), 500);
  const ticker  = normalizeTicker(opts.ticker);

  const base = {
    enabled: enabled(),
    available: false,
    windowDays: days,
    horizon,
    generatedAt: new Date().toISOString(),
  };

  if (!base.enabled) {
    return { ...base, reason: 'disabled', message: 'SIGNAL_OUTCOMES_ENABLED is not true' };
  }
  if (!db) {
    return { ...base, reason: 'database_not_configured', message: 'DATABASE_URL is required for signal outcomes' };
  }

  let rows;
  try {
    const res = await db.query(`
      WITH signals AS (
        SELECT DISTINCT ON (cr.ticker, (cr.created_at AT TIME ZONE 'Asia/Kolkata')::date)
               cr.ticker,
               cr.tier,
               cr.category,
               cr.sector,
               cr.direction,
               cr.last_price::float8 AS entry,
               cr.created_at,
               (cr.created_at AT TIME ZONE 'Asia/Kolkata')::date AS signal_date
          FROM consensus_results cr
         WHERE cr.tier IN ('S','A','B','C')
           AND cr.direction IN ('long','short')
           AND cr.last_price > 0
           AND cr.created_at >= NOW() - make_interval(days => $1::int)
           AND ($4::text IS NULL OR cr.ticker = $4::text)
         ORDER BY cr.ticker,
                  (cr.created_at AT TIME ZONE 'Asia/Kolkata')::date,
                  cr.created_at ASC
      )
      SELECT s.ticker, s.tier, s.category, s.sector, s.direction,
             s.entry, s.created_at,
             s.signal_date::text AS signal_date,
             x.close::float8     AS exit_close,
             x.trade_date::text  AS exit_date,
             m.bars::int         AS bars_available,
             m.max_high::float8  AS max_high,
             m.min_low::float8   AS min_low
        FROM signals s
        LEFT JOIN LATERAL (
          SELECT b.close, b.trade_date
            FROM symbol_bars b
           WHERE b.symbol = s.ticker
             AND b.trade_date > s.signal_date
           ORDER BY b.trade_date ASC
          OFFSET ($2::int - 1) LIMIT 1
        ) x ON TRUE
        LEFT JOIN LATERAL (
          SELECT COUNT(*) AS bars, MAX(b.high) AS max_high, MIN(b.low) AS min_low
            FROM (
              SELECT high, low
                FROM symbol_bars
               WHERE symbol = s.ticker
                 AND trade_date > s.signal_date
               ORDER BY trade_date ASC
               LIMIT $2::int
            ) b
        ) m ON TRUE
       ORDER BY s.created_at DESC
       LIMIT $3::int
    `, [days, horizon, MAX_SIGNALS + 1, ticker]);

    rows = res.rows;
  } catch (e) {
    if (e.code === '42P01') {
      return { ...base, reason: 'schema_missing', message: 'consensus_results or symbol_bars table is missing — run migrations' };
    }
    throw e;
  }

  const truncated = rows.length > MAX_SIGNALS;
  if (truncated) rows = rows.slice(0, MAX_SIGNALS);

  const summary = summarizeSignals(rows, horizon);
  const completed = summary.signals.filter(s => s.status === 'completed').length;

  return {
    ...base,
    available: true,
    truncated,
    signalCap: MAX_SIGNALS,
    coverage: {
      signals: summary.signals.length,
      completed,
      pending: summary.signals.length - completed,
    },
    totals: summary.totals,
    byTier: summary.byTier,
    byCategory: summary.byCategory,
    byDirection: summary.byDirection,
    signals: summary.signals.slice(0, limit),
  };
}

module.exports = {
  enabled,
  getPerformance,
  summarizeSignals,
  normalizeTicker,
  MAX_SIGNALS,
};
