'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const {
  STOCK_CHECK_CATALOG,
  REGIME_CHECK_CATALOG,
  HYPE_NOTE,
  computeBreadth,
  computeRegimeChecks,
  computeStockChecks,
} = require('../src/engines/swingFramework');
const { computeSwingFacts } = require('../src/engines/swingIndicators');

const DAY = 24 * 3600 * 1000;
const T0 = Date.UTC(2025, 0, 1);

function bar(i, c, opts = {}) {
  const o = opts.o ?? c;
  const h = opts.h ?? Math.max(o, c) + 0.5;
  const l = opts.l ?? Math.min(o, c) - 0.5;
  const v = opts.v ?? 1000;
  return { t: T0 + i * DAY, o, h, l, c, v };
}

function rising(n, opts = {}) {
  const start = opts.start ?? 100;
  const step = opts.step ?? 0.5;
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = start + step * i;
    const last = i === n - 1;
    out.push(bar(i, last && opts.lastClose != null ? opts.lastClose : c, {
      o: last && opts.lastOpen != null ? opts.lastOpen : c - 0.5,
      h: last && opts.lastHigh != null ? opts.lastHigh : c + 0.5,
      l: last && opts.lastLow != null ? opts.lastLow : c - 0.5,
      v: last && opts.lastVolume != null ? opts.lastVolume : 1000,
    }));
  }
  return out;
}

function checkById(checks, id) {
  const c = checks.find(x => x.id === id);
  assert.ok(c, `missing check ${id}`);
  return c;
}

describe('swingFramework breadth', () => {
  test('computes up-4%, MA participation and 52-week highs/lows from stored bars', () => {
    const a = rising(250, { step: 0.5 });
    a[a.length - 1] = bar(249, 236, { o: 225, h: 236.5, l: 224.5, v: 2000 });
    const b = Array.from({ length: 250 }, (_, i) => bar(i, 100, { h: 100.5, l: 99.5 }));
    b[249] = bar(249, 99.7, { o: 100, h: 100.5, l: 99.6 });
    const c = Array.from({ length: 30 }, (_, i) => bar(i, 100, { h: 100.5, l: 99.5 }));
    const breadth = computeBreadth(new Map([['A', a], ['B', b], ['C', c]]));

    assert.equal(breadth.symbols, 3);
    assert.equal(breadth.up4, 1);
    assert.equal(breadth.up4Pct, 33.33);
    assert.equal(breadth.eligible20, 3);
    assert.equal(breadth.above20, 1);
    assert.equal(breadth.eligible50, 2);
    assert.equal(breadth.above50, 1);
    assert.equal(breadth.eligible52, 2);
    assert.equal(breadth.newHighs52, 1);
    assert.equal(breadth.newLows52, 0);
    assert.equal(breadth.above50Pct, 50);
    assert.ok(breadth.asOf);
  });

  test('returns an empty breadth object for missing input', () => {
    const b = computeBreadth(null);
    assert.equal(b.symbols, 0);
    assert.equal(b.up4Pct, null);
  });
});

describe('swingFramework market regime checks', () => {
  test('reports every regime check as na when benchmark history is missing', () => {
    const checks = computeRegimeChecks([], null);
    assert.equal(checks.length, REGIME_CHECK_CATALOG.length);
    assert.ok(checks.every(c => c.status === 'na'));
  });

  test('identifies a follow-through day on day 4 of a rally attempt', () => {
    const bars = [];
    for (let i = 0; i < 40; i++) bars.push(bar(i, 100, { h: 100.5, l: 99.5, v: 1000 }));
    const n = bars.length;
    bars[n - 4] = bar(n - 4, 95, { o: 99, h: 99.5, l: 94.5, v: 900 });
    bars[n - 3] = bar(n - 3, 96, { o: 95.5, h: 96.5, l: 95, v: 900 });
    bars[n - 2] = bar(n - 2, 97, { o: 96.5, h: 97.5, l: 96, v: 900 });
    bars[n - 1] = bar(n - 1, 99, { o: 97.2, h: 99.3, l: 97, v: 1500 });

    const checks = computeRegimeChecks(bars, null);
    const ftd = checkById(checks, 'followThroughDay');
    assert.equal(ftd.status, 'pass');
    assert.match(ftd.actual, /day 4/);
    assert.match(ftd.actual, /FTD confirmed/);

    const dist = checkById(checks, 'distributionDays');
    assert.equal(dist.status, 'pass');
    assert.match(dist.actual, /0 distribution days/);
  });

  test('flags four distribution days as defensive', () => {
    const bars = [];
    for (let i = 0; i < 60; i++) bars.push(bar(i, 100, { h: 100.5, l: 99.5, v: 1000 }));
    const idx = [40, 45, 50, 55];
    for (const i of idx) {
      bars[i] = bar(i, 99.5, { o: 100, h: 100.2, l: 99.3, v: 1200 });
      bars[i + 1] = bar(i + 1, 100, { o: 99.6, h: 100.4, l: 99.4, v: 1000 });
    }
    bars[59] = bar(59, 100.2, { o: 100, h: 100.4, l: 99.8, v: 1000 });
    const checks = computeRegimeChecks(bars, null);
    const dist = checkById(checks, 'distributionDays');
    assert.equal(dist.status, 'fail');
    assert.match(dist.actual, /4 distribution days/);
  });

  test('applies the 200-DMA, breadth and index-structure rules', () => {
    const bench = rising(260, { step: 0.4 });
    bench[259] = bar(259, 205, { o: 203, h: 205.5, l: 202.5, v: 1500 });
    const breadth = {
      symbols: 100, up4: 6, up4Pct: 6,
      above20: 60, above20Pct: 60, eligible20: 90,
      above50: 55, above50Pct: 55, eligible50: 80,
      newHighs52: 8, newLows52: 2, eligible52: 100,
    };
    const pass = computeRegimeChecks(bench, breadth);
    for (const id of ['index200dma', 'breadthUp4', 'breadthAbove20', 'breadthAbove50', 'newHighsVsLows', 'indexStructure']) {
      assert.equal(checkById(pass, id).status, 'pass', `${id} should pass`);
    }
    assert.match(checkById(pass, 'breadthUp4').actual, /6 of 100/);
    assert.match(checkById(pass, 'breadthAbove20').actual, /60 of 90/);
    assert.match(checkById(pass, 'breadthAbove50').actual, /55 of 80/);

    const weakBreadth = {
      symbols: 100, up4: 2, up4Pct: 2,
      above20: 20, above20Pct: 20, eligible20: 90,
      above50: 10, above50Pct: 10, eligible50: 80,
      newHighs52: 1, newLows52: 9, eligible52: 100,
    };
    const fail = computeRegimeChecks(bench, weakBreadth);
    for (const id of ['breadthUp4', 'breadthAbove20', 'breadthAbove50', 'newHighsVsLows', 'indexStructure']) {
      assert.equal(checkById(fail, id).status, 'fail', `${id} should fail`);
    }

    const falling = rising(260, { step: -0.2, start: 160 });
    assert.equal(checkById(computeRegimeChecks(falling, breadth), 'index200dma').status, 'fail');
  });
});

describe('swingFramework per-stock theory checks', () => {
  test('reports every stock check as na when no bars exist, covering the full catalog', () => {
    const res = computeStockChecks([], null, {});
    assert.equal(res.checks.length, STOCK_CHECK_CATALOG.length);
    assert.deepEqual(res.checks.map(c => c.id), STOCK_CHECK_CATALOG.map(c => c.id));
    assert.ok(res.checks.every(c => c.status === 'na'));
    assert.equal(res.summary.na, STOCK_CHECK_CATALOG.length);
    assert.equal(res.summary.pass, 0);
    assert.equal(res.summary.fail, 0);
  });

  test('a steady rising stock passes trend, pivot and breakout checks while unavailable criteria stay na', () => {
    const bars = rising(300);
    bars[299] = bar(299, 252, { o: 249.5, h: 252.5, l: 249, v: 4000 });
    const bench = Array.from({ length: 300 }, (_, i) => bar(i, 100 + 0.1 * i, { h: 100.1 * i + 0.5, l: 100 + 0.1 * i - 0.5, v: 1000 }));
    const facts = computeSwingFacts(bars, bench);
    const res = computeStockChecks(bars, facts, { benchmarkBars: bench, fundamentals: null });
    const c = id => checkById(res.checks, id);

    assert.equal(c('tsmom').status, 'pass');
    assert.equal(c('high52proximity').status, 'pass');
    assert.equal(c('high20').status, 'pass');
    assert.equal(c('rs6m').status, 'pass');
    assert.equal(c('stage2').status, 'pass');
    assert.equal(c('livermorePivot').status, 'pass');
    assert.equal(c('darvasBox').status, 'pass');

    assert.equal(c('vcp').status, 'fail');
    assert.equal(c('pocketPivot').status, 'fail');
    assert.equal(c('episodicPivot').status, 'fail');
    assert.equal(c('gapHold').status, 'fail');

    for (const id of ['fnoBuildUp', 'fnoBan', 'bulkBlock', 'shortDelivery', 'indexInclusion', 'resultGap', 'earningsSurprise', 'pead', 'multiFactor', 'canslim', 'driehaus', 'lynchPeg', 'fisher', 'buffett', 'greenblatt', 'qglp', 'smile', 'indianGurus']) {
      assert.equal(c(id).status, 'na', `${id} should be na`);
    }
    assert.equal(c('xsmom12_1').status, 'na');
    assert.equal(res.summary.pass + res.summary.fail + res.summary.na, res.checks.length);
  });

  test('12-1 momentum compares the stock against the benchmark when a year of history exists', () => {
    const bars = rising(400, { step: 0.3 });
    const bench = rising(400, { step: 0.1 });
    const res = computeStockChecks(bars, null, { benchmarkBars: bench });
    const m = checkById(res.checks, 'xsmom12_1');
    assert.equal(m.status, 'pass');
    assert.match(m.actual, /stock .* vs Nifty 500/);
  });

  test('12-1 momentum tolerates a benchmark fetch that starts just short of 365 days', () => {
    const bars = rising(356, { step: 0.3 });
    const bench = rising(356, { step: 0.1 });
    const res = computeStockChecks(bars, null, { benchmarkBars: bench });
    const m = checkById(res.checks, 'xsmom12_1');
    assert.equal(m.status, 'pass');
  });

  test('episodic pivot and 4% momentum burst pass on a gap-up with 6x volume closing at the high', () => {
    const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, { o: 100, h: 101, l: 99, v: 1000 }));
    bars.push(bar(30, 109, { o: 105, h: 110, l: 104, v: 6000 }));
    const res = computeStockChecks(bars, null, {});
    const ep = checkById(res.checks, 'episodicPivot');
    assert.equal(ep.status, 'pass');
    assert.match(ep.actual, /gap 5%/);
    assert.match(ep.actual, /volume 6× avg20/);
    const burst = checkById(res.checks, 'momentumBurst4');
    assert.equal(burst.status, 'pass');
    const gap = checkById(res.checks, 'gapHold');
    assert.equal(gap.status, 'fail');
    assert.match(gap.actual, /held 0 sessions/);
  });

  test('gap hold passes after two sessions above the gap floor', () => {
    const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, { o: 100, h: 101, l: 99, v: 1000 }));
    bars.push(bar(30, 105, { o: 103, h: 106, l: 102, v: 3000 }));
    bars.push(bar(31, 104.5, { o: 105, h: 105.5, l: 103, v: 1200 }));
    bars.push(bar(32, 106, { o: 104.5, h: 106.5, l: 104, v: 1200 }));
    const res = computeStockChecks(bars, null, {});
    const g = checkById(res.checks, 'gapHold');
    assert.equal(g.status, 'pass');
    assert.match(g.actual, /held 2 sessions/);
  });

  test('pocket pivot passes on an up day whose volume beats every prior down-day volume near the 50-DMA', () => {
    const bars = Array.from({ length: 60 }, (_, i) => bar(i, 100, { o: 100, h: 100.5, l: 99.5, v: 1000 }));
    bars[57] = bar(57, 99.5, { o: 100, h: 100, l: 99.4, v: 2000 });
    bars[59] = bar(59, 100.5, { o: 100, h: 100.6, l: 99.9, v: 3000 });
    const res = computeStockChecks(bars, null, {});
    const p = checkById(res.checks, 'pocketPivot');
    assert.equal(p.status, 'pass');
    assert.match(p.actual, /up day yes/);
  });

  test('VCP passes when ATR contracts, price holds above the 50-DMA near the high, and volume dries up', () => {
    const bars = [];
    for (let i = 0; i < 230; i++) {
      const c = 100 + 0.4 * i;
      bars.push(bar(i, c, { o: c - 0.2, h: c + 1, l: c - 1, v: 1000 }));
    }
    for (let i = 230; i < 240; i++) {
      bars.push(bar(i, 194, { o: 194, h: 195, l: 193, v: 1000 }));
    }
    for (let i = 240; i < 260; i++) {
      bars.push(bar(i, 196, { o: 196, h: 196.5, l: 195.5, v: 500 }));
    }
    const facts = computeSwingFacts(bars, []);
    const res = computeStockChecks(bars, facts, {});
    const v = checkById(res.checks, 'vcp');
    assert.equal(v.status, 'pass');
    assert.match(v.actual, /ATR/);
  });

  test('flat base passes on a tight sideways range with volume dry-up', () => {
    const bars = Array.from({ length: 60 }, (_, i) => bar(i, 101, { o: 101, h: 102, l: 98, v: i === 59 ? 800 : 1000 }));
    const res = computeStockChecks(bars, null, {});
    const f = checkById(res.checks, 'flatBase');
    assert.equal(f.status, 'pass');
    assert.match(f.actual, /base depth/);
  });

  test('high tight flag passes on a 95% flagpole, 15% three-week pullback on drying volume', () => {
    const bars = [];
    for (let i = 0; i < 10; i++) bars.push(bar(i, 100, { h: 100.5, l: 99.5, v: 1000 }));
    for (let i = 10; i <= 38; i++) {
      const c = 100 + ((i - 10) / 28) * 95;
      bars.push(bar(i, c, { o: c, h: c + 0.5, l: c - 0.5, v: 1000 }));
    }
    const peak = 195;
    for (let i = 39; i < 60; i++) {
      const c = peak - ((i - 38) / 21) * 30;
      bars.push(bar(i, c, { o: c, h: c + 0.5, l: c - 0.5, v: 400 }));
    }
    const facts = computeSwingFacts(bars, []);
    const res = computeStockChecks(bars, facts, {});
    const h = checkById(res.checks, 'highTightFlag');
    assert.equal(h.status, 'pass');
    assert.match(h.actual, /flagpole 95%/);
    assert.match(h.actual, /pullback 15.38%/);
  });

  test('cup with handle passes on a 20% twenty-week cup with a shallow handle', () => {
    const bars = [];
    for (let i = 0; i < 20; i++) bars.push(bar(i, 99, { o: 99, h: 99.5, l: 98.5, v: 1000 }));
    bars.push(bar(20, 99, { o: 99, h: 100, l: 98.5, v: 1000 }));
    for (let i = 21; i < 56; i++) {
      const frac = (i - 20) / 35;
      const c = 99 - frac * 19;
      bars.push(bar(i, c, { o: c, h: c + 0.5, l: c - 0.5, v: 1000 }));
    }
    for (let i = 56; i < 70; i++) {
      const c = 85 + ((i - 56) / 13) * 11;
      bars.push(bar(i, c, { o: c, h: Math.min(98, c + 0.5), l: c - 0.5, v: 1000 }));
    }
    for (let i = 70; i < 80; i++) {
      bars.push(bar(i, 94, { o: 94, h: 95, l: 92, v: 1000 }));
    }
    const facts = computeSwingFacts(bars, []);
    const res = computeStockChecks(bars, facts, {});
    const cup = checkById(res.checks, 'cupHandle');
    assert.equal(cup.status, 'pass');
    assert.match(cup.actual, /cup depth 20\.5%/);
  });

  test('cup with handle notes a breakout above the prior handle high on volume', () => {
    const bars = [];
    for (let i = 0; i < 20; i++) bars.push(bar(i, 99, { o: 99, h: 99.5, l: 98.5, v: 1000 }));
    bars.push(bar(20, 99, { o: 99, h: 100, l: 98.5, v: 1000 }));
    for (let i = 21; i < 56; i++) {
      const frac = (i - 20) / 35;
      const c = 99 - frac * 19;
      bars.push(bar(i, c, { o: c, h: c + 0.5, l: c - 0.5, v: 1000 }));
    }
    for (let i = 56; i < 70; i++) {
      const c = 85 + ((i - 56) / 13) * 11;
      bars.push(bar(i, c, { o: c, h: Math.min(98, c + 0.5), l: c - 0.5, v: 1000 }));
    }
    for (let i = 70; i < 80; i++) bars.push(bar(i, 94, { o: 94, h: 95, l: 92, v: 1000 }));
    bars.push(bar(80, 97, { o: 95, h: 97.5, l: 94.8, v: 4000 }));
    const facts = computeSwingFacts(bars, []);
    const res = computeStockChecks(bars, facts, {});
    const cup = checkById(res.checks, 'cupHandle');
    assert.equal(cup.status, 'pass');
    assert.match(cup.actual, /handle breakout above prior handle high on ≥1\.4× volume/);
  });

  test('quantitative fundamental proxies pass from cached fundamentals', () => {
    const bars = rising(300);
    bars[299] = bar(299, 252, { o: 249.5, h: 252.5, l: 249, v: 4000 });
    const fundamentals = {
      profitGrowth3Pct: 30,
      salesGrowth3Pct: 25,
      roePct: 22,
      rocePct: 25,
      debtToEquity: 0.3,
      pegRatio: 0.8,
      earningsYieldPct: 7,
      marketCapCr: 3000,
    };
    const facts = computeSwingFacts(bars, []);
    const res = computeStockChecks(bars, facts, { fundamentals });
    for (const id of ['canslim', 'lynchPeg', 'buffett', 'greenblatt', 'qglp', 'smile', 'indianGurus']) {
      assert.equal(checkById(res.checks, id).status, 'pass', `${id} should pass`);
    }
    assert.equal(checkById(res.checks, 'driehaus').status, 'na');
    assert.equal(checkById(res.checks, 'fisher').status, 'na');
    assert.match(HYPE_NOTE, /Elliott wave/);
  });
});
