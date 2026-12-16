// ── Consensus direction symmetry + BUY / SELL / WAIT action tags ──────────────
//
// Regression coverage for:
//   1. Confidence is a vote weight, not a multiplier on the directional score
//      (raw long 75 / short 25 with equal confidence must score identically).
//   2. The backend emits BUY for accepted longs, SELL for accepted shorts and
//      WAIT for rejected/neutral records, with a plain-language rationale.
//   3. Explainability flags are interpreted from the dominant side, so bearish
//      flags support SELL and count as risk only for BUY.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const consensus = require('../src/engines/consensusEngine');

const ENGINES = ['emavol', 'lux', 'trendspider', 'chartprime', 'algoalpha'];

function mk(score, direction, overrides = {}) {
  return ENGINES.map(engine => ({
    engine,
    score: typeof score === 'function' ? score(engine) : score,
    direction: typeof direction === 'function' ? direction(engine) : direction,
    confidence: typeof overrides.confidence === 'function'
      ? overrides.confidence(engine)
      : (overrides.confidence != null ? overrides.confidence : 0.75),
    subscores: (overrides.subscores && overrides.subscores[engine]) || {},
    flags: overrides.flags || [],
    timeframe_scores: {},
  }));
}

const STRONG_SUBSCORES = {
  emavol: { volume: 80, trendQuality: 80 },
  chartprime: { bos: 90, orderBlock: 80, liquiditySweep: 80, institutionalPrint: 80 },
};

describe('consensus score direction symmetry', () => {
  test('mirrored long and short inputs produce the same consensus score', () => {
    const long  = consensus.run(mk(75, 'long',  { confidence: 0.6 }), { ticker: 'LONG' });
    const short = consensus.run(mk(25, 'short', { confidence: 0.6 }), { ticker: 'SHORT' });

    assert.equal(long.ok, true);
    assert.equal(short.ok, true);
    assert.equal(long.consensusScore, short.consensusScore);
    assert.ok(long.consensusScore >= 70, `expected >= 70, got ${long.consensusScore}`);
  });

  test('uniform confidence scaling does not change the consensus score', () => {
    const low  = consensus.run(mk(75, 'long', { confidence: 0.6 }), { ticker: 'LOW' });
    const high = consensus.run(mk(75, 'long', { confidence: 0.9 }), { ticker: 'HIGH' });

    assert.equal(low.consensusScore, high.consensusScore);
    // Confidence still flows into the confidence metric used by tier floors.
    assert.ok(high.confidenceScore > low.confidenceScore);
  });

  test('non-uniform confidence weights each engine vote without deflating longs', () => {
    const conf = { emavol: 0.6, lux: 0.9, trendspider: 0.6, chartprime: 0.9, algoalpha: 0.6 };
    const long  = consensus.run(mk(75, 'long',  { confidence: e => conf[e] }), { ticker: 'LONG' });
    const short = consensus.run(mk(25, 'short', { confidence: e => conf[e] }), { ticker: 'SHORT' });

    assert.equal(long.consensusScore, short.consensusScore);
  });

  test('realistic long scores are no longer crushed by the data-depth multiplier', () => {
    const longScores = { emavol: 58, lux: 74, trendspider: 61, chartprime: 56, algoalpha: 59 };
    const result = consensus.run(mk(e => longScores[e], 'long', { confidence: 0.65 }), { ticker: 'HDFC' });

    assert.equal(result.ok, true);
    assert.ok(result.consensusScore >= 55,
      `expected >= 55 after removing score deflation, got ${result.consensusScore}`);
  });
});

describe('BUY / SELL / WAIT action tags', () => {
  test('strong accepted long setup is tagged BUY (Tier S) with bullish rationale', () => {
    const res = consensus.run(mk(100, 'long', {
      confidence: 1,
      subscores: STRONG_SUBSCORES,
      flags: ['bullish_bos', 'ema_stack_full', 'strong_accumulation', 'bullish_fvg_present'],
    }), { ticker: 'BUYLONG' });

    assert.equal(res.tier, 'S');
    assert.equal(res.rejected, false);
    assert.equal(res.signal, 'BUY');
    assert.match(res.signalWhy, /^BUY \(Tier S\): 5\/5 engines agree on the bullish side/);
    assert.match(res.signalWhy, /Support: /);
    assert.match(res.explain.positiveSignals.join(' | '), /bullish Break of Structure/);
  });

  test('strong accepted short setup is tagged SELL (Tier S) with bearish rationale', () => {
    const res = consensus.run(mk(0, 'short', {
      confidence: 1,
      subscores: STRONG_SUBSCORES,
      flags: ['bearish_bos', 'full_mtf_bearish_alignment', 'strong_bear_market_structure', 'below_ema50'],
    }), { ticker: 'SELLSHORT' });

    assert.equal(res.tier, 'S');
    assert.equal(res.rejected, false);
    assert.equal(res.signal, 'SELL');
    assert.match(res.signalWhy, /^SELL \(Tier S\): 5\/5 engines agree on the bearish side/);
    const support = res.explain.positiveSignals.join(' | ');
    assert.match(support, /bearish Break of Structure/);
    assert.match(support, /all 3 timeframes bearish aligned/);
    assert.doesNotMatch(res.explain.riskSignals.join(' | '), /bearish Break of Structure/);
  });

  test('split engines are rejected with signal WAIT and the direction-gate reason', () => {
    const engines = ENGINES.map((engine, i) => ({
      engine,
      score: i < 2 ? 70 : i < 4 ? 30 : 50,
      direction: i < 2 ? 'long' : i < 4 ? 'short' : 'neutral',
      confidence: 0.8,
      subscores: {},
      flags: [],
    }));
    const res = consensus.run(engines, { ticker: 'SPLIT' });

    assert.equal(res.ok, false);
    assert.equal(res.rejected, true);
    assert.equal(res.signal, 'WAIT');
    assert.match(res.signalWhy, /^WAIT: direction_gate/);
    assert.match(res.signalWhy, /Votes/);
  });

  test('long explain lists bearish flags as risks, not support', () => {
    const res = consensus.run(mk(80, 'long', {
      confidence: 0.8,
      flags: ['bullish_bos', 'bearish_fvg', 'below_ema50'],
    }), { ticker: 'MIXED' });

    const support = res.explain.positiveSignals.join(' | ');
    const risks   = res.explain.riskSignals.join(' | ');
    assert.match(support, /bullish Break of Structure/);
    assert.doesNotMatch(support, /bearish fair value gap/);
    assert.match(risks, /bearish fair value gap/);
    assert.match(risks, /below EMA50/);
  });
});

describe('calibration preserves and refreshes action tags', () => {
  function rec(score, i) {
    return {
      ok: true,
      rejected: false,
      ticker: `T${i}`,
      consensusScore: score,
      tier: 'REJECT',
      direction: i % 2 === 0 ? 'short' : 'long',
      agreementCount: 5,
      agreementPct: 100,
      confidenceScore: 80,
      falseBORisk: 10,
      explain: {
        summary: `T${i}: Tier REJECT. 5/5 engines agree.`,
        positiveSignals: [i % 2 === 0 ? 'Bearish structure' : 'Bullish structure'],
        riskSignals: [],
      },
    };
  }

  test('tiers map to BUY / SELL / WAIT with a concrete why for every evaluated row', () => {
    const records = Array.from({ length: 20 }, (_, i) => rec(40 + i * 3, i));
    const { results, meta } = consensus.calibrateRun(records);

    assert.equal(meta.method, 'percentile');
    results.forEach(r => {
      if (r.tier === 'REJECT') {
        assert.equal(r.signal, 'WAIT');
        assert.ok(r.signalWhy.startsWith('WAIT:'));
      } else if (r.direction === 'short') {
        assert.equal(r.signal, 'SELL');
        assert.match(r.signalWhy, new RegExp(`^SELL \\(Tier ${r.tier}\\)`));
      } else {
        assert.equal(r.signal, 'BUY');
        assert.match(r.signalWhy, new RegExp(`^BUY \\(Tier ${r.tier}\\)`));
      }
      assert.ok(r.signalWhy.length > 20, 'why should explain the tag');
    });

    const low = results.find(r => r.consensusScore === 40);
    assert.equal(low.rejectReason, 'score_below_cutoff');
    assert.match(low.signalWhy, /below this scan's Tier C cutoff/);

    const top = results.find(r => r.consensusScore === 97);
    assert.equal(top.tier, 'S');
    assert.equal(top.signal, 'BUY');
    assert.match(top.signalWhy, /Support: Bullish structure/);
    assert.match(top.explain.summary, /Tier S\./);
  });
});
