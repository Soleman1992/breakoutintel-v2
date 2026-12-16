// ── riskSizing (Phase 3) ─────────────────────────────────────────────────────
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const risk = require('../src/services/riskSizing');

const DAY = 86400000;
const bar = (i, h = 110, l = 100, c = 105) => ({
  t: Date.UTC(2026, 0, 1) + i * DAY,
  o: c, h, l, c, v: 1000,
});
const FLAT = Array.from({ length: 20 }, (_, i) => bar(i));

describe('RISK_TOOLS_ENABLED', () => {
  let saved;
  beforeEach(() => { saved = process.env.RISK_TOOLS_ENABLED; delete process.env.RISK_TOOLS_ENABLED; });
  afterEach(() => {
    if (saved === undefined) delete process.env.RISK_TOOLS_ENABLED;
    else process.env.RISK_TOOLS_ENABLED = saved;
  });

  test('strict true only', () => {
    assert.equal(risk.enabled(), false);
    process.env.RISK_TOOLS_ENABLED = 'TRUE';
    assert.equal(risk.enabled(), true);
    process.env.RISK_TOOLS_ENABLED = '1';
    assert.equal(risk.enabled(), false);
  });
});

describe('positionSize', () => {
  test('1% of ₹1,00,000 at ₹5 risk buys 200 shares', () => {
    const r = risk.positionSize({ capital: 100000, riskPct: 1, entry: 100, stop: 95, target: 110 });
    assert.equal(r.shares, 200);
    assert.equal(r.riskPerShare, 5);
    assert.equal(r.riskBudget, 1000);
    assert.equal(r.riskAmount, 1000);
    assert.equal(r.actualRiskPct, 1);
    assert.equal(r.positionValue, 20000);
    assert.equal(r.positionPct, 20);
    assert.equal(r.rewardAmount, 2000);
    assert.equal(r.rewardRisk, 2);
    assert.equal(r.cappedByPositionCap, false);
    assert.equal(r.warning, null);
  });

  test('the position cap wins when the risk budget would buy too much', () => {
    const r = risk.positionSize({ capital: 100000, riskPct: 2, entry: 100, stop: 99, maxPositionPct: 25 });
    assert.equal(r.shares, 250);            // cap = 25% of capital = 250 shares
    assert.equal(r.cappedByPositionCap, true);
    assert.equal(r.positionPct, 25);
    assert.equal(r.actualRiskPct, 0.25);    // actually risking less than intended
  });

  test('a budget below one share yields 0 shares and a warning', () => {
    const r = risk.positionSize({ capital: 100, riskPct: 1, entry: 100, stop: 90 });
    assert.equal(r.shares, 0);
    assert.match(r.warning, /smaller than one share/);
  });

  test('no target means no reward figures', () => {
    const r = risk.positionSize({ capital: 100000, riskPct: 1, entry: 100, stop: 95 });
    assert.equal(r.rewardAmount, null);
    assert.equal(r.rewardRisk, null);
  });

  test('invalid inputs are rejected, never guessed', () => {
    const bad = [
      { capital: 0, riskPct: 1, entry: 100, stop: 95 },
      { capital: 100000, riskPct: 0, entry: 100, stop: 95 },
      { capital: 100000, riskPct: 1, entry: 0, stop: 95 },
      { capital: 100000, riskPct: 1, entry: 100, stop: 0 },
      { capital: 100000, riskPct: 1, entry: 100, stop: 100 },   // cannot define risk
      { capital: 100000, riskPct: 1, entry: 100, stop: 105 },   // stop above entry
      { capital: 100000, riskPct: 1, entry: 100, stop: 95, target: 90 },
      { capital: 100000, riskPct: 1, entry: 100, stop: 95, maxPositionPct: 0 },
      { capital: 100000, riskPct: 101, entry: 100, stop: 95 },
    ];
    for (const p of bad) {
      assert.throws(() => risk.positionSize(p), /must be|Stop must|Target must/);
    }
  });
});

describe('suggestTrailingStop', () => {
  test('raises the stop to highestHigh - 2.5*ATR', () => {
    const r = risk.suggestTrailingStop({ bars: FLAT, currentStop: 80, lastPrice: 105 });
    assert.equal(r.applicable, true);
    assert.equal(r.atr, 10);
    assert.equal(r.highestHigh, 110);
    assert.equal(r.rawTrail, 85);
    assert.equal(r.suggestedStop, 85);
    assert.equal(r.action, 'raise');
    assert.equal(r.belowTrail, false);
    assert.equal(r.distancePct, 19.05);
  });

  test('never trails down: an existing higher stop is kept', () => {
    const r = risk.suggestTrailingStop({ bars: FLAT, currentStop: 90, lastPrice: 105 });
    assert.equal(r.rawTrail, 85);
    assert.equal(r.suggestedStop, 90);
    assert.equal(r.action, 'keep');
    assert.match(r.note, /never moves down/);
  });

  test('no stored stop => set_stop', () => {
    const r = risk.suggestTrailingStop({ bars: FLAT, currentStop: null, lastPrice: 105 });
    assert.equal(r.action, 'set_stop');
    assert.equal(r.suggestedStop, 85);
  });

  test('price below the trail is flagged below_trail, not silently applied', () => {
    const r = risk.suggestTrailingStop({ bars: FLAT, currentStop: 80, lastPrice: 80 });
    assert.equal(r.action, 'below_trail');
    assert.equal(r.trailAction, 'raise');
    assert.equal(r.belowTrail, true);
    assert.match(r.note, /Review the exit/);
  });

  test('the high is measured only from bars on/after the buy date', () => {
    const bars = FLAT.map((b, i) => i < 16 ? { ...b, h: 200 } : b);
    const buyDate = new Date(bars[16].t).toISOString().slice(0, 10);
    const r = risk.suggestTrailingStop({ bars, buyDate, currentStop: null, lastPrice: 105 });
    assert.equal(r.highestHigh, 110);        // the 200 highs are pre-entry
    assert.equal(r.barsUsed, 4);
    assert.equal(r.windowStart, buyDate);
  });

  test('no bars since entry is reported, not approximated from pre-entry data', () => {
    const future = new Date(Date.UTC(2027, 0, 1)).toISOString().slice(0, 10);
    const r = risk.suggestTrailingStop({ bars: FLAT, buyDate: future });
    assert.equal(r.applicable, false);
    assert.equal(r.reason, 'no_bars_since_entry');
  });

  test('too little history returns insufficient_bars', () => {
    const r = risk.suggestTrailingStop({ bars: FLAT.slice(0, 10) });
    assert.equal(r.applicable, false);
    assert.equal(r.reason, 'insufficient_bars');
    assert.equal(r.barsUsed, 10);
  });

  test('without a buy date it uses the recent window and says so', () => {
    const r = risk.suggestTrailingStop({ bars: FLAT });
    assert.equal(r.applicable, true);
    assert.ok(r.windowStart);
    assert.equal(r.suggestedStop, 85);
  });
});
