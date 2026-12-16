// ── Signal performance math ───────────────────────────────────────────────────
// Pure tests for summarizeSignals(): forward returns, short inversion, pending
// exclusion, MFE/MAE and aggregation. No DB, no network.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const sp = require('../src/services/signalPerformance');

const ROWS = [
  { ticker: 'AAA', tier: 'S', category: 'LARGECAP', sector: 'Tech', direction: 'long',
    entry: 100, signal_date: '2026-11-03', created_at: '2026-11-03T10:00:00Z',
    exit_close: 110, exit_date: '2026-11-10', bars_available: 5, max_high: 112, min_low: 98 },
  { ticker: 'BBB', tier: 'A', category: 'MIDCAP', sector: 'Auto', direction: 'short',
    entry: 200, signal_date: '2026-11-04', created_at: '2026-11-04T10:00:00Z',
    exit_close: 190, exit_date: '2026-11-11', bars_available: 5, max_high: 205, min_low: 185 },
  { ticker: 'CCC', tier: 'B', category: 'SMALLCAP', sector: 'Pharma', direction: 'long',
    entry: 50, signal_date: '2026-11-05', created_at: '2026-11-05T10:00:00Z',
    exit_close: 49, exit_date: '2026-11-12', bars_available: 5, max_high: 51, min_low: 48.5 },
  { ticker: 'DDD', tier: 'S', category: 'LARGECAP', sector: 'Tech', direction: 'long',
    entry: 100, signal_date: '2026-11-06', created_at: '2026-11-06T10:00:00Z',
    exit_close: null, exit_date: null, bars_available: 3, max_high: 103, min_low: 99 },
  { ticker: 'EEE', tier: 'C', category: 'MICROCAP', sector: null, direction: 'short',
    entry: 10, signal_date: '2026-11-07', created_at: '2026-11-07T10:00:00Z',
    exit_close: null, exit_date: null, bars_available: 0, max_high: null, min_low: null },
];

describe('summarizeSignals', () => {
  const out = sp.summarizeSignals(ROWS, 5);
  const bySym = Object.fromEntries(out.signals.map(s => [s.ticker, s]));

  test('long return is price appreciation', () => {
    assert.equal(bySym.AAA.returnPct, 10);
    assert.equal(bySym.AAA.status, 'completed');
  });

  test('short return is inverted — a fall is a gain', () => {
    assert.equal(bySym.BBB.returnPct, 5);
    assert.equal(bySym.BBB.mfePct, 7.5);   // entry 200 → low 185
    assert.equal(bySym.BBB.maePct, -2.5);  // entry 200 → high 205
  });

  test('MFE/MAE for a long position use high and low', () => {
    assert.equal(bySym.AAA.mfePct, 12);
    assert.equal(bySym.AAA.maePct, -2);
  });

  test('insufficient forward bars are PENDING and excluded from stats', () => {
    assert.equal(bySym.DDD.status, 'pending');
    assert.equal(bySym.DDD.returnPct, null);
    assert.equal(out.totals.n, 3);
    assert.equal(out.totals.pending, 2);
  });

  test('no bars at all is no_bars, never a flat 0%', () => {
    assert.equal(bySym.EEE.status, 'no_bars');
    assert.equal(bySym.EEE.returnPct, null);
  });

  test('aggregate stats match hand computation', () => {
    assert.equal(out.totals.winRate, 66.67);
    assert.equal(out.totals.avgReturnPct, 4.33);
    assert.equal(out.totals.medianReturnPct, 5);
    assert.equal(out.totals.avgWinPct, 7.5);
    assert.equal(out.totals.avgLossPct, -2);
    assert.equal(out.totals.bestPct, 10);
    assert.equal(out.totals.worstPct, -2);
    assert.equal(out.totals.profitFactor, 7.5);
    assert.equal(out.totals.avgMfePct, 7.17);
    assert.equal(out.totals.avgMaePct, -2.5);
  });

  test('groups are sorted by completed sample size', () => {
    assert.equal(out.byTier[0].key, 'S');
    assert.equal(out.byTier[0].n, 1);
    assert.equal(out.byTier[0].pending, 1);
    assert.equal(out.byDirection[0].key, 'long');
    assert.equal(out.byDirection[0].n, 2);
  });

  test('a longer horizon turns completed rows into pending', () => {
    const out20 = sp.summarizeSignals(ROWS, 20);
    assert.equal(out20.totals.n, 0);
    assert.equal(out20.totals.winRate, null);
    assert.equal(out20.totals.pending, 5);
  });
});

describe('signal performance flags/helpers', () => {
  let saved;

  beforeEach(() => { saved = process.env.SIGNAL_OUTCOMES_ENABLED; delete process.env.SIGNAL_OUTCOMES_ENABLED; });
  afterEach(() => {
    if (saved === undefined) delete process.env.SIGNAL_OUTCOMES_ENABLED;
    else process.env.SIGNAL_OUTCOMES_ENABLED = saved;
  });

  test('flag is parsed strictly', () => {
    assert.equal(sp.enabled(), false);
    process.env.SIGNAL_OUTCOMES_ENABLED = 'true';
    assert.equal(sp.enabled(), true);
    process.env.SIGNAL_OUTCOMES_ENABLED = 'yes';
    assert.equal(sp.enabled(), false);
  });

  test('ticker normalisation strips Yahoo suffixes', () => {
    assert.equal(sp.normalizeTicker(' reliance.ns '), 'RELIANCE');
    assert.equal(sp.normalizeTicker('tcs.BO'), 'TCS');
    assert.equal(sp.normalizeTicker(null), null);
  });

  test('getPerformance is honest when disabled or DB-less', async () => {
    const off = await sp.getPerformance({}, {});
    assert.equal(off.enabled, false);
    assert.equal(off.reason, 'disabled');
    assert.equal(off.totals, undefined);

    process.env.SIGNAL_OUTCOMES_ENABLED = 'true';
    const noDb = await sp.getPerformance(null, {});
    assert.equal(noDb.available, false);
    assert.equal(noDb.reason, 'database_not_configured');
  });

  test('getPerformance maps DB rows and reports coverage', async () => {
    process.env.SIGNAL_OUTCOMES_ENABLED = 'true';
    let captured = null;
    const db = {
      query: async (sql, params) => {
        captured = { sql, params };
        return {
          rows: [{
            ticker: 'AAA', tier: 'S', category: 'LARGECAP', sector: 'Tech',
            direction: 'long', entry: 100, created_at: '2026-11-03T10:00:00Z',
            signal_date: '2026-11-03', exit_close: 110, exit_date: '2026-11-10',
            bars_available: 5, max_high: 112, min_low: 98,
          }],
        };
      },
    };

    const out = await sp.getPerformance(db, { days: 90, horizon: 5, limit: 10 });

    assert.equal(captured.params[0], 90);
    assert.equal(captured.params[1], 5);
    assert.equal(captured.params[2], sp.MAX_SIGNALS + 1);
    assert.equal(captured.params[3], null);
    assert.match(captured.sql, /DISTINCT ON/);
    assert.match(captured.sql, /symbol_bars/);

    assert.equal(out.available, true);
    assert.equal(out.truncated, false);
    assert.deepEqual(out.coverage, { signals: 1, completed: 1, pending: 0 });
    assert.equal(out.signals.length, 1);
    assert.equal(out.signals[0].returnPct, 10);
    assert.equal(out.totals.n, 1);
  });

  test('getPerformance reports a missing schema instead of throwing', async () => {
    process.env.SIGNAL_OUTCOMES_ENABLED = 'true';
    const db = {
      query: async () => {
        const err = new Error('relation "consensus_results" does not exist');
        err.code = '42P01';
        throw err;
      },
    };
    const out = await sp.getPerformance(db, {});
    assert.equal(out.available, false);
    assert.equal(out.reason, 'schema_missing');
  });
});
