'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeBars,
  sma,
  smaAtOffset,
  atrSeries,
  rsiWilderSeries,
  trailingRange,
  trailingReturnPct,
  avgVolumePrev,
  highestHighPrior,
  aggregateWeekly,
  computeSwingFacts,
} = require('../src/engines/swingIndicators');
const { DEFINITIONS_BY_ID } = require('../src/engines/scannerDirectory');
const { evaluateDefinition } = require('../src/engines/scannerEvaluator');

const DAY = 24 * 3600 * 1000;
const START = Date.UTC(2025, 0, 1);

function assertClose(actual, expected, eps = 1e-9) {
  assert.equal(typeof actual, 'number', `expected a number, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= eps, `expected ${actual} to be within ${eps} of ${expected}`);
}

function risingBars(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + 0.5 * i;
    const last = i === n - 1;
    out.push({
      t: START + i * DAY,
      o: last ? 249.5 : c - 0.5,
      h: last ? 252.5 : c + 1,
      l: last ? 249 : c - 1,
      c: last ? 252 : c,
      v: last ? 4000 : 1000,
    });
  }
  return out;
}

function benchmarkBars(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + 0.1 * i;
    out.push({ t: START + i * DAY, o: c, h: c + 0.5, l: c - 0.5, c, v: 1000 });
  }
  return out;
}

function fallingBars(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = 300 - 0.5 * i;
    out.push({ t: START + i * DAY, o: c + 0.5, h: c + 1, l: c - 1, c, v: 1000 });
  }
  return out;
}

describe('swingIndicators.normalizeBars', () => {
  test('sorts oldest to newest, drops invalid rows and does not coerce null OHLC to zero', () => {
    const out = normalizeBars([
      { t: 2, c: 10, h: 9, l: 11, o: 12, v: -5 },
      { t: 1, c: 5, o: null, h: null, l: null, v: null },
      { t: 3, c: 0, o: 1, h: 1, l: 1, v: 1 },
      { t: 4, c: -2, o: 1, h: 1, l: 1, v: 1 },
      { t: 5, c: NaN, o: 1, h: 1, l: 1, v: 1 },
      null,
      { t: 6, c: 15, o: 14, h: 13, l: 16, v: '120' },
    ]);
    assert.equal(out.length, 3);
    assert.deepEqual(out.map(b => b.t), [1, 2, 6]);
    assert.deepEqual(out[0], { t: 1, o: 5, h: 5, l: 5, c: 5, v: 0 });
    assert.deepEqual(out[1], { t: 2, o: 12, h: 12, l: 10, c: 10, v: 0 });
    assert.deepEqual(out[2], { t: 6, o: 14, h: 15, l: 14, c: 15, v: 120 });
  });

  test('returns an empty array for non-array input', () => {
    assert.deepEqual(normalizeBars(null), []);
    assert.deepEqual(normalizeBars({}), []);
  });
});

describe('moving averages and offsets', () => {
  test('sma averages only a full window and returns null when history is short', () => {
    assert.equal(sma([1, 2, 3, 4], 2), 3.5);
    assert.equal(sma([1, 2, 3], 3), 2);
    assert.equal(sma([1, 2], 3), null);
    assert.equal(sma([1, NaN, 3], 2), null);
    assert.equal(sma([1, 2], 0), null);
  });

  test('smaAtOffset ends at the specified bar offset from the latest bar', () => {
    assert.equal(smaAtOffset([1, 2, 3, 4, 5], 2, 1), 3.5);
    assert.equal(smaAtOffset([1, 2, 3, 4, 5], 3, 0), 4);
    assert.equal(smaAtOffset([1, 2, 3], 2, 2), null);
    assert.equal(smaAtOffset([1, 2, 3], 2, -1), null);
  });
});

describe('ATR (Wilder)', () => {
  test('warms up with a simple average then Wilder-smooths, using true range including gaps', () => {
    const bars = [];
    for (let i = 0; i < 20; i++) {
      const c = 100 + (i === 15 ? 30 : 0);
      bars.push({ o: c, h: c + 1, l: c - 1, c });
    }
    const atr = atrSeries(bars, 14);
    assert.equal(atr.length, 20);
    assert.equal(atr[13], null);
    assert.equal(atr[14], 2);
    // The gap bar at index 15 has true range 31; check the recurrence from then on.
    const expected = [];
    let prevClose = 100;
    for (let i = 1; i < bars.length; i++) {
      const b = bars[i];
      expected.push(Math.max(b.h - b.l, Math.abs(b.h - prevClose), Math.abs(b.l - prevClose)));
      prevClose = b.c;
    }
    let a = expected.slice(0, 14).reduce((x, y) => x + y, 0) / 14;
    assertClose(atr[14], a);
    for (let i = 15; i < bars.length; i++) {
      a = (a * 13 + expected[i - 1]) / 14;
      assertClose(atr[i], a);
    }
  });

  test('returns all nulls when there are not enough bars for the initial ATR', () => {
    assert.deepEqual(atrSeries([], 14), []);
    assert.deepEqual(atrSeries([{ o: 1, h: 1, l: 1, c: 1 }], 14), [null]);
    assert.deepEqual(atrSeries(new Array(14).fill({ o: 1, h: 1, l: 1, c: 1 }).map((b, i) => ({ ...b, c: 1 + i })), 14), new Array(14).fill(null));
  });
});

describe('RSI (Wilder)', () => {
  test('monotonic series saturate at 100 and 0; flat series is 50', () => {
    const up = rsiWilderSeries([1, 2, 3, 4, 5, 6], 2);
    const down = rsiWilderSeries([6, 5, 4, 3, 2, 1], 2);
    const flat = rsiWilderSeries([5, 5, 5, 5, 5, 5], 2);
    assert.equal(up[1], null);
    assert.equal(up[2], 100);
    assert.equal(up[5], 100);
    assert.equal(down[2], 0);
    assert.equal(down[5], 0);
    assert.equal(flat[2], 50);
    assert.equal(flat[5], 50);
  });

  test('a 2-period RSI stays within 0..100 on mixed changes', () => {
    const rsi = rsiWilderSeries([100, 101, 99, 102, 98, 100, 101], 2);
    assert.equal(rsi[0], null);
    assert.equal(rsi[1], null);
    for (let i = 2; i < rsi.length; i++) {
      assert.ok(rsi[i] >= 0 && rsi[i] <= 100);
    }
    assert.ok(rsi[2] < 100 && rsi[2] > 0);
  });

  test('returns all nulls when history is too short', () => {
    assert.deepEqual(rsiWilderSeries([1, 2], 2), [null, null]);
    assert.deepEqual(rsiWilderSeries([1, 2, 3], 0), [null, null, null]);
  });
});

describe('range, return and prior-session helpers', () => {
  test('trailingRange needs at least 200 bars inside the 365-day window', () => {
    function bars(n) {
      return Array.from({ length: n }, (_, i) => ({
        t: START + i * DAY, o: 100, h: 110 + i, l: 90 - i, c: 100, v: 1,
      }));
    }
    const r199 = trailingRange(bars(199), 365);
    assert.equal(r199.bars, 199);
    assert.equal(r199.high, null);
    assert.equal(r199.low, null);

    const r200 = trailingRange(bars(200), 365);
    assert.equal(r200.bars, 200);
    assert.equal(r200.high, 110 + 199);
    assert.equal(r200.low, 90 - 199);

    const old = bars(200).map((b, i) => ({ ...b, t: START + i * 2 * DAY }));
    const spread = trailingRange(old, 365);
    assert.ok(spread.bars < 200);
    assert.equal(spread.high, null);
  });

  test('trailingReturnPct uses the latest close versus the last close at or before the target date', () => {
    const bars = risingBars(300);
    // Last bar is t = START + 299d, target = START + 117d, close at index 117 = 158.5.
    assertClose(trailingReturnPct(bars, 182), ((252 - 158.5) / 158.5) * 100);
    const bench = benchmarkBars(300);
    assertClose(trailingReturnPct(bench, 182), ((129.9 - 111.7) / 111.7) * 100);
    assert.equal(trailingReturnPct(bars.slice(0, 100), 182), null);
    assert.equal(trailingReturnPct([], 182), null);
    const badBase = risingBars(300);
    badBase[117] = { ...badBase[117], c: 0 };
    assert.equal(trailingReturnPct(badBase, 182), null);
  });

  test('avgVolumePrev and highestHighPrior use the prior N sessions and exclude today', () => {
    const bars = [10, 20, 30, 40, 50, 1000].map((v, i) => ({
      t: START + i * DAY, o: 100, h: 100 + i, l: 90, c: 100, v,
    }));
    assert.equal(avgVolumePrev(bars, 3), 40);
    assert.equal(highestHighPrior(bars, 3), 104);
    assert.equal(avgVolumePrev(bars.slice(0, 3), 3), null);
    assert.equal(highestHighPrior(bars.slice(0, 3), 3), null);
    assert.equal(highestHighPrior([], 1), null);
  });
});

describe('aggregateWeekly', () => {
  test('groups Monday-Friday plus weekend IST timestamps into Mon-Sun weeks', () => {
    const ist = (y, m, d, h = 10) => Date.UTC(y, m - 1, d, h - 5, -30);
    const bars = [
      { t: ist(2026, 1, 2), o: 100, h: 102, l: 99, c: 101, v: 10 },   // Fri Jan 2
      { t: ist(2026, 1, 4), o: 101, h: 105, l: 100, c: 104, v: 20 },  // Sun Jan 4
      { t: ist(2026, 1, 5), o: 104, h: 106, l: 103, c: 105, v: 30 },  // Mon Jan 5
      { t: ist(2026, 1, 6), o: 105, h: 107, l: 104, c: 106, v: 40 },  // Tue Jan 6
      { t: ist(2026, 1, 12), o: 106, h: 108, l: 105, c: 107, v: 50 }, // Mon Jan 12
    ].sort((a, b) => a.t - b.t);
    const weeks = aggregateWeekly(bars);
    assert.equal(weeks.length, 3);
    assert.equal(new Date(weeks[0].t).toISOString().slice(0, 10), '2025-12-29');
    assert.deepEqual(
      { o: weeks[0].o, h: weeks[0].h, l: weeks[0].l, c: weeks[0].c, v: weeks[0].v },
      { o: 100, h: 105, l: 99, c: 104, v: 30 }
    );
    assert.equal(new Date(weeks[1].t).toISOString().slice(0, 10), '2026-01-05');
    assert.deepEqual(
      { o: weeks[1].o, h: weeks[1].h, l: weeks[1].l, c: weeks[1].c, v: weeks[1].v },
      { o: 104, h: 107, l: 103, c: 106, v: 70 }
    );
    assert.equal(weeks[2].v, 50);
    assert.equal(weeks[2].c, 107);
  });
});

describe('computeSwingFacts — full synthetic history', () => {
  const bars = risingBars(300);
  const bench = benchmarkBars(300);
  const facts = computeSwingFacts(bars, bench);

  test('latest bar snapshot is preserved (no smoothing of displayed prices)', () => {
    assert.equal(facts.barsCount, 300);
    assert.equal(facts.close, 252);
    assert.equal(facts.prevClose, 249);
    assert.equal(facts.dayOpen, 249.5);
    assert.equal(facts.dayHigh, 252.5);
    assert.equal(facts.dayLow, 249);
    assert.equal(facts.volume, 4000);
    assert.equal(facts.lastBarDate, new Date(START + 299 * DAY).toISOString().slice(0, 10));
  });

  test('moving averages and 52-week range match independent calculations', () => {
    const closes = bars.map(b => b.c);
    const meanLast = n => closes.slice(-n).reduce((a, b) => a + b, 0) / n;
    assertClose(facts.sma50, meanLast(50));
    assertClose(facts.sma150, meanLast(150));
    assertClose(facts.sma200, meanLast(200));
    assertClose(facts.sma200Prev1M, closes.slice(0, closes.length - 21).slice(-200).reduce((a, b) => a + b, 0) / 200);
    assert.equal(facts.sma200Rising1M, true);
    assert.equal(facts.high52, 252.5);
    assert.equal(facts.low52, 99);
  });

  test('relative strength compares stock and benchmark six-month returns', () => {
    assertClose(facts.return6MPct, ((252 - 158.5) / 158.5) * 100);
    assertClose(facts.benchmarkReturn6MPct, ((129.9 - 111.7) / 111.7) * 100);
    assertClose(facts.relativeStrength6MPct, facts.return6MPct - facts.benchmarkReturn6MPct);
  });

  test('volume and pivot helpers correctly exclude the current bar', () => {
    assert.equal(facts.volumeAvg20Prev, 1000);
    assert.equal(facts.volumeAvg50Prev, 1000);
    assert.equal(facts.volumeRatio20, 4);
    assert.equal(facts.pivotHigh50Prev, 250);
    assert.equal(facts.pivotHigh20Prev, 250);
  });

  test('ATR, ATR contraction/expansion and RSI(2) are computed from normalized bars', () => {
    assert.ok(facts.atr14 > 0);
    assert.ok(facts.atr14Prev20 > 0);
    assert.ok(facts.atr14ChangePct > 0);
    assert.equal(facts.rsi2, 100);
  });

  test('weekly facts aggregate bars and require enough weekly history', () => {
    const weeks = aggregateWeekly(bars);
    const wc = weeks.map(w => w.c);
    assert.equal(facts.weeklyBarsCount, weeks.length);
    assert.equal(facts.weeklyClose, wc.at(-1));
    assert.equal(facts.weeklyVolume, weeks.at(-1).v);
    assert.ok(weeks.length >= 34);
    assertClose(facts.weeklySma30, wc.slice(-30).reduce((a, b) => a + b, 0) / 30);
    assertClose(facts.weeklySma30FourWeeksAgo, wc.slice(0, -4).slice(-30).reduce((a, b) => a + b, 0) / 30);
    assert.ok(facts.weeklyVolumeRatio30 > 0);
  });

  test('scanner rules can match on the computed technical facts', () => {
    for (const id of ['minervini-trend-template', 'oneil-breakout', 'darvas-box-breakout', 'relative-strength-leaders', 'volume-surge-delivery']) {
      const ev = evaluateDefinition(DEFINITIONS_BY_ID[id], facts);
      assert.equal(ev.status, 'matched', `${id}: ${JSON.stringify(ev.criteria.filter(c => c.status !== 'pass'))}`);
      assert.equal(ev.missingCount, 0);
    }
  });
});

describe('computeSwingFacts — insufficient inputs and missing benchmark', () => {
  test('empty bars return an honest empty facts object', () => {
    const f = computeSwingFacts([], []);
    assert.equal(f.barsCount, 0);
    assert.equal(f.close, null);
    assert.equal(f.sma50, null);
    assert.equal(f.high52, null);
    assert.equal(f.rsi2, null);
    assert.equal(f.weeklyBarsCount, 0);
  });

  test('60 daily bars lack 150/200-DMA, 52-week range and 6-month returns', () => {
    const f = computeSwingFacts(risingBars(60), benchmarkBars(60));
    assert.equal(f.barsCount, 60);
    assert.ok(f.sma50 != null);
    assert.equal(f.sma150, null);
    assert.equal(f.sma200, null);
    assert.equal(f.sma200Rising1M, null);
    assert.equal(f.high52, null);
    assert.equal(f.low52, null);
    assert.equal(f.return6MPct, null);
    assert.equal(f.benchmarkReturn6MPct, null);
    assert.equal(f.relativeStrength6MPct, null);
    assert.equal(f.weeklySma30, null);
    const ev = evaluateDefinition(DEFINITIONS_BY_ID['minervini-trend-template'], f);
    assert.equal(ev.status, 'insufficient_data');
    assert.ok(ev.missingCount > 0);
    assert.equal(ev.failCount, 0);
  });

  test('missing benchmark history leaves the relative-strength criterion unknown, not failed', () => {
    const f = computeSwingFacts(risingBars(300), []);
    assert.equal(f.benchmarkReturn6MPct, null);
    assert.equal(f.return6MPct != null, true);
    assert.equal(f.relativeStrength6MPct, null);
    const s1 = evaluateDefinition(DEFINITIONS_BY_ID['minervini-trend-template'], f);
    assert.equal(s1.status, 'insufficient_data');
    assert.equal(s1.criteria.find(c => c.key === 'rsAboveBenchmark6M').status, 'missing');
    assert.equal(s1.failCount, 0);
    const s7 = evaluateDefinition(DEFINITIONS_BY_ID['relative-strength-leaders'], f);
    assert.equal(s7.status, 'insufficient_data');
    assert.equal(s7.criteria.find(c => c.key === 'rsAboveBenchmark6M').status, 'missing');
  });

  test('a falling stock fails Minervini rather than being reported as missing data', () => {
    const f = computeSwingFacts(fallingBars(300), benchmarkBars(300));
    assert.ok(f.sma200 != null);
    assert.equal(f.barsCount, 300);
    const ev = evaluateDefinition(DEFINITIONS_BY_ID['minervini-trend-template'], f);
    assert.equal(ev.status, 'not_matched');
    assert.equal(ev.matched, false);
    assert.ok(ev.failCount > 0);
  });
});

function cupHandleBars(opts = {}) {
  const out = [];
  const push = (c, h, l, v = 1000) => {
    const i = out.length;
    out.push({ t: START + i * DAY, o: c, h, l, c, v });
  };
  for (let i = 0; i < 20; i++) push(99, 99.5, 98.5);
  push(99, 100, 98.5);
  for (let i = 21; i < 56; i++) {
    const frac = (i - 20) / 35;
    const c = 99 - frac * 19;
    push(c, c + 0.5, c - 0.5);
  }
  for (let i = 56; i < 70; i++) {
    const c = 85 + ((i - 56) / 13) * 11;
    push(c, Math.min(98, c + 0.5), c - 0.5);
  }
  for (let i = 70; i < 80; i++) push(94, 95, 92, 1000);
  if (opts.breakout) push(97, 97.5, 94.8, 4000);
  return out;
}

describe('computeSwingFacts — cup and handle', () => {
  test('extracts cup and handle facts and matches the S9 scanner', () => {
    const facts = computeSwingFacts(cupHandleBars(), []);
    assert.equal(facts.cupHigh, 100);
    assert.equal(facts.cupLow, 79.5);
    assert.equal(facts.cupDepthPct, 20.5);
    assert.equal(facts.cupDeclineSessions, 35);
    assert.equal(facts.handleLength, 10);
    assert.equal(facts.handleHigh, 95);
    assert.equal(facts.handleLow, 92);
    assert.equal(facts.cupBreakout, false);
    const ev = evaluateDefinition(DEFINITIONS_BY_ID['cup-handle'], facts);
    assert.equal(ev.status, 'matched');
    assert.equal(ev.passCount, 7);
    assert.equal(ev.missingCount, 0);
  });

  test('flags a breakout above the prior handle high on 1.4x volume', () => {
    const facts = computeSwingFacts(cupHandleBars({ breakout: true }), []);
    assert.equal(facts.cupBreakout, true);
    assert.equal(facts.volumeRatio20, 4);
    assert.equal(facts.handleLength, 10);
    const ev = evaluateDefinition(DEFINITIONS_BY_ID['cup-handle'], facts);
    assert.equal(ev.status, 'matched');
    const handleDepth = ev.criteria.find(c => c.key === 'handleDepthAtMost10Pct');
    assert.match(handleDepth.actual, /breakout above prior handle high on ≥1\.4× volume/);
  });

  test('under 70 bars leaves cup-handle facts null and the scanner insufficient', () => {
    const facts = computeSwingFacts(risingBars(60), []);
    assert.equal(facts.cupDepthPct, null);
    assert.equal(facts.handleDepthPct, null);
    const ev = evaluateDefinition(DEFINITIONS_BY_ID['cup-handle'], facts);
    assert.equal(ev.status, 'insufficient_data');
    assert.equal(ev.missingCount, 7);
    assert.equal(ev.failCount, 0);
  });

  test('a cup deeper than 35% fails the depth criterion rather than matching', () => {
    const bars = cupHandleBars();
    bars[55] = { ...bars[55], o: 60, h: 60.5, l: 59.5, c: 60 };
    const facts = computeSwingFacts(bars, []);
    assert.ok(facts.cupDepthPct > 35);
    const ev = evaluateDefinition(DEFINITIONS_BY_ID['cup-handle'], facts);
    assert.equal(ev.status, 'not_matched');
    assert.equal(ev.criteria.find(c => c.key === 'cupDepth12to35').status, 'fail');
    assert.equal(ev.criteria.find(c => c.key === 'cupLengthAtLeast7Weeks').status, 'pass');
  });
});
