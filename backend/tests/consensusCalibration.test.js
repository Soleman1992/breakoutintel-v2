// ── Consensus tier calibration ────────────────────────────────────────────────
//
// Production published 73/73 rows as tier REJECT because the absolute gates
// (70-95) sit outside the engines' reachable score band (~19-53). calibrateRun()
// re-tiers a whole scan against its own score distribution while keeping the
// absolute quality floors. These tests pin that behaviour: strict floors,
// monotonic tiers, non-empty ranking, honest REJECT flags, small-sample
// fallback, and summary consistency.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const consensus = require('../src/engines/consensusEngine');

function rec(score, overrides = {}) {
  return {
    ok: true,
    rejected: false,
    ticker: `T${String(score).padStart(3, '0')}`,
    consensusScore: score,
    tier: 'REJECT',
    direction: 'long',
    agreementCount: 4,
    agreementPct: 80,
    confidenceScore: 72,
    falseBORisk: 30,
    explain: { summary: `T${score}: Tier REJECT. 4/5 engines agree.` },
    ...overrides,
  };
}

function mkEngines(score, direction = 'long') {
  const names = ['emavol', 'lux', 'trendspider', 'chartprime', 'algoalpha'];
  return names.map(engine => ({
    engine, score, direction, confidence: 0.5, subscores: {}, flags: [],
  }));
}

describe('consensus.run reject semantics', () => {
  test('tier REJECT implies rejected=true', () => {
    const result = consensus.run(mkEngines(10), { ticker: 'LOW' });
    assert.equal(result.ok, true);
    assert.equal(result.tier, 'REJECT');
    assert.equal(result.rejected, true);
  });
});

describe('calibrateRun', () => {
  test('small sample falls back to absolute gates, normalising flags', () => {
    const records = [rec(50), rec(40, { tier: 'C' })];
    const { results, meta } = consensus.calibrateRun(records);

    assert.equal(meta.method, 'absolute_gates');
    assert.equal(meta.cutoffs, null);
    assert.equal(results[0].tier, 'REJECT');
    assert.equal(results[0].rejected, true);
    assert.equal(results[1].tier, 'C');
    assert.equal(results[1].rejected, false);
  });

  test('percentile calibration is strict, non-empty and monotonic', () => {
    const records = Array.from({ length: 100 }, (_, i) => rec(i + 1, {
      agreementCount: 5,
      falseBORisk: 10,
      confidenceScore: 80,
    }));

    const { results, meta } = consensus.calibrateRun(records);

    assert.equal(meta.method, 'percentile');
    assert.equal(meta.sample, 100);
    assert.ok(meta.cutoffs.S >= meta.cutoffs.A);
    assert.ok(meta.cutoffs.A >= meta.cutoffs.B);
    assert.ok(meta.cutoffs.B >= meta.cutoffs.C);

    const counts = { S: 0, A: 0, B: 0, C: 0, REJECT: 0 };
    results.forEach(r => counts[r.tier]++);
    assert.ok(counts.S > 0 && counts.A > 0 && counts.B > 0 && counts.C > 0);
    assert.ok(counts.REJECT > 0);

    const rank = { S: 0, A: 1, B: 2, C: 3, REJECT: 4 };
    const byScore = [...results].sort((a, b) => b.consensusScore - a.consensusScore);
    for (let i = 1; i < byScore.length; i++) {
      assert.ok(rank[byScore[i].tier] >= rank[byScore[i - 1].tier],
        `tier order violated at score ${byScore[i].consensusScore}`);
    }

    // Every tier change keeps rejected flag and summary consistent.
    const promoted = results.find(r => r.tier !== 'REJECT');
    assert.equal(promoted.rejected, false);
    assert.match(promoted.explain.summary, new RegExp(`Tier ${promoted.tier}\\.`));
  });

  test('absolute quality floors outrank a top-percentile score', () => {
    const records = Array.from({ length: 20 }, (_, i) => rec(i + 1, {
      agreementCount: 5,
      falseBORisk: 10,
      confidenceScore: 80,
    }));
    // Top score, but only 3/5 agreement and dangerous false-breakout risk.
    records[19].consensusScore = 100;
    records[19].agreementCount = 3;
    records[19].falseBORisk = 60;

    const { results } = consensus.calibrateRun(records);
    const top = results.find(r => r.consensusScore === 100);
    assert.equal(top.tier, 'C', 'S/A need 4+ agreement; B caps FB risk at 45');
    assert.equal(top.rejected, false);
  });

  test('REJECT-tier records never remain in the accepted set', () => {
    const records = Array.from({ length: 30 }, (_, i) => rec(i + 1, {
      agreementCount: 3,
      falseBORisk: 80,
      confidenceScore: 30,
    }));
    const { results } = consensus.calibrateRun(records);
    results.forEach(r => {
      if (r.tier === 'REJECT') assert.equal(r.rejected, true);
      else assert.equal(r.rejected, false);
    });
  });

  test('non-evaluated records pass through untouched', () => {
    const failed = { ok: false, rejected: true, tier: 'REJECT', rejectReason: 'fetch_failed' };
    const records = Array.from({ length: 20 }, (_, i) => rec(i + 1));
    records.push(failed);
    const { results } = consensus.calibrateRun(records);
    assert.deepEqual(results.find(r => r.ok === false), failed);
  });
});
