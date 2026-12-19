/**
 * swingFramework.js — maps the market-timing, breadth, chart-pattern,
 * event-driven, derivative, fundamental and academic checklists onto the swing
 * scanner results as explicit pass/fail/na tick marks.
 *
 * Pure functions over stored daily bars; no network or database access.
 * Bars: oldest -> newest, shape { t (ms), o, h, l, c, v }.
 * Criteria that need data we do not store (F&O OI, delivery, SUE, earnings
 * dates, bulk/block deals) return 'na' with a reason instead of guessing.
 */

'use strict';

const {
  normalizeBars,
  sma,
  computeSwingFacts,
} = require('./swingIndicators');

const DAY_MS = 24 * 3600 * 1000;

function round2(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

function pct1(v) {
  const n = round2(v);
  return n == null ? '—' : `${n}%`;
}

function dateOf(t) {
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '—';
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function avg(values) {
  if (!Array.isArray(values) || !values.length) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

const STOCK_GROUPS = {
  trend: 'Trend & momentum',
  pattern: 'Chart patterns',
  event: 'Event-driven',
  derivatives: 'India derivatives',
  fundamental: 'Fundamentals',
  academic: 'Academic factors',
};

const STOCK_CHECK_CATALOG = [
  { id: 'tsmom', group: 'trend', label: 'Time-series momentum (200-DMA)', expected: 'Close > 200-DMA', note: 'Moskowitz, Ooi & Pedersen (2012); Paul Tudor Jones\' 200-DMA rule.' },
  { id: 'xsmom12_1', group: 'trend', label: '12-1 momentum', expected: '12-month return skipping the latest month > Nifty 500 12-1', note: 'Jegadeesh & Titman (1993) cross-sectional momentum.' },
  { id: 'high52proximity', group: 'trend', label: '52-week high proximity', expected: 'Close within 5% of the 52-week high', note: 'George & Hwang (2004): nearness to the 52-week high predicts returns.' },
  { id: 'high20', group: 'trend', label: 'New 20-day high', expected: 'Close > highest high of the prior 20 sessions', note: 'Short-term breakout leadership.' },
  { id: 'rs6m', group: 'trend', label: 'Relative strength vs Nifty 500 (6M)', expected: '6-month stock return > 6-month Nifty 500 return', note: 'Momentum leadership versus the broad market.' },
  { id: 'stage2', group: 'trend', label: 'Weinstein Stage 2', expected: 'Weekly close > rising 30-week MA', note: 'Stan Weinstein stage analysis; the S4 screen is the strict crossover version.' },
  { id: 'livermorePivot', group: 'trend', label: 'Livermore pivotal point', expected: 'Close > prior 50-day high on volume > 20-day average', note: 'Jesse Livermore: buy pivotal points on expanding volume.' },
  { id: 'darvasBox', group: 'trend', label: 'Darvas box breakout', expected: '20-day high breakout, within 10% of 52-week high, volume > 2× average', note: 'Nicolas Darvas box method (same rules as the S3 screen).' },

  { id: 'vcp', group: 'pattern', label: 'VCP contraction', expected: 'ATR contracting, close > 50-DMA, within 15% of 52-week high, volume dry-up', note: 'Mark Minervini volatility contraction pattern (same rules as the S5 screen).' },
  { id: 'pocketPivot', group: 'pattern', label: 'Pocket pivot', expected: 'Up day, volume > every down-day volume of the prior 10 sessions, near 10- or 50-DMA', note: 'Pradeep Bonde / Kristjan Kullamägi pocket pivot.' },
  { id: 'highTightFlag', group: 'pattern', label: 'High tight flag', expected: '90–120% gain in 4–8 weeks, then 10–25% pullback over 3–5 weeks on declining volume', note: 'O\'Neil / Minervini high tight flag; breakout above the flag high on big volume confirms.' },
  { id: 'flatBase', group: 'pattern', label: 'Flat base', expected: 'Depth ≤15%, close within 5% of base high, dry-up or breakout on ≥40–50% volume', note: 'O\'Neil flat base; 7–65 weeks of sideways action.' },
  { id: 'cupHandle', group: 'pattern', label: 'Cup with handle', expected: 'Cup depth 12–35%, ≥7 weeks, recovery near high, shallow handle', note: 'O\'Neil cup with handle; mechanical approximation of a discretionary shape.' },

  { id: 'episodicPivot', group: 'event', label: 'Episodic pivot', expected: 'Gap or move ≥4% on ≥5× average volume, close in top 25% of the day\'s range', note: 'Pradeep Bonde episodic pivot: 4–10%+ on 5–10× volume, closing near the high.' },
  { id: 'momentumBurst4', group: 'event', label: '4% momentum burst', expected: '+4% day on ≥2× average volume out of a tight 10-day base', note: 'Stockbee 4% breakout / momentum burst.' },
  { id: 'gapHold', group: 'event', label: 'Gap held 2–3 sessions', expected: 'Recent gap-up ≥2% that held for at least 2 sessions', note: 'Result-day gap continuation proxy; earnings dates are not stored.' },
  { id: 'resultGap', group: 'event', label: 'Result-day gap continuation', expected: 'Gap held after an earnings/result day', note: 'Earnings/result calendar is not collected.' },
  { id: 'earningsSurprise', group: 'event', label: 'SUE / analyst revisions', expected: 'Top-decile standardized unexpected earnings and rising estimates', note: 'Analyst estimates and revisions are not collected.' },

  { id: 'fnoBuildUp', group: 'derivatives', label: 'F&O long build-up', expected: 'Price, open interest and volume rising; rollover/cost of carry supportive', note: 'F&O open interest and rollover data are not collected.' },
  { id: 'fnoBan', group: 'derivatives', label: 'Not in F&O ban list', expected: 'Stock is outside the NSE F&O ban list', note: 'NSE ban list is not collected.' },
  { id: 'bulkBlock', group: 'derivatives', label: 'Bulk/block deal support', expected: 'Bulk or block deals at a premium', note: 'Bulk/block deal data are not collected.' },
  { id: 'shortDelivery', group: 'derivatives', label: 'Short delivery signal', expected: 'Elevated short delivery quantity', note: 'Short-delivery data are not collected.' },
  { id: 'indexInclusion', group: 'derivatives', label: 'Index / F&O inclusion', expected: 'Index or F&O inclusion flow', note: 'Index inclusion data are not collected.' },

  { id: 'canslim', group: 'fundamental', label: 'CANSLIM growth proxy', expected: 'Profit growth ≥25%, sales growth ≥20%, ROE ≥15%', note: 'Annual-growth proxy; quarterly EPS acceleration and sponsorship are not collected.' },
  { id: 'driehaus', group: 'fundamental', label: 'Driehaus earnings acceleration', expected: 'Accelerating quarterly earnings and sales', note: 'Quarterly acceleration data are not collected.' },
  { id: 'lynchPeg', group: 'fundamental', label: 'Lynch PEG', expected: 'PEG > 0 and < 1', note: 'Peter Lynch growth at a reasonable price.' },
  { id: 'fisher', group: 'fundamental', label: 'Fisher scuttlebutt', expected: 'Qualitative management and product checks', note: 'Qualitative checks are manual.' },
  { id: 'buffett', group: 'fundamental', label: 'Buffett / Munger quality', expected: 'ROE ≥15% and debt/equity ≤1', note: 'Quality and moat checks are simplified to two ratios.' },
  { id: 'greenblatt', group: 'fundamental', label: 'Greenblatt magic formula', expected: 'Earnings yield ≥6% and ROCE ≥20%', note: 'Joel Greenblatt high-return, high-yield screen.' },
  { id: 'qglp', group: 'fundamental', label: 'QGLP', expected: 'Growth ≥20%, ROE ≥15%, PEG <1, debt/equity ≤1', note: 'Quality, growth, longevity, price framework.' },
  { id: 'smile', group: 'fundamental', label: 'SMILE small/mid growth', expected: 'Market cap ≤₹5,000 Cr, sales and profit growth ≥20%, ROE ≥15%', note: 'Small/mid-cap growth proxy.' },
  { id: 'indianGurus', group: 'fundamental', label: 'Indian gurus growth proxy', expected: 'Profit growth ≥25%, ROE ≥20%, PEG <1.5', note: 'Jhunjhunwala / Damani style growth-and-quality proxy.' },

  { id: 'pead', group: 'academic', label: 'Post-earnings drift', expected: 'Enter after a positive earnings surprise', note: 'Earnings dates and surprises are not collected.' },
  { id: 'multiFactor', group: 'academic', label: 'Multi-factor score', expected: 'Combined value, momentum, quality and low-volatility ranking', note: 'Cross-sectional multi-factor ranking is not computed here.' },
];

const REGIME_CHECK_CATALOG = [
  { id: 'index200dma', label: '200-DMA rule (PTJ)', expected: 'Nifty 500 close > 200-DMA (risk-on)', note: 'Time-series momentum; below the 200-DMA, stand aside.' },
  { id: 'followThroughDay', label: 'Follow-through day (O\'Neil)', expected: 'Rally attempt day 4–7 gains ≥1.5% on higher volume', note: 'An FTD confirms a new uptrend; before it, stay defensive.' },
  { id: 'distributionDays', label: 'Distribution days (O\'Neil)', expected: 'Fewer than 4 lower-high-volume selloff days in 4–5 weeks', note: '4–5 distribution days in 4–5 weeks signals institutional selling; cut exposure.' },
  { id: 'breadthUp4', label: 'Breadth: stocks up ≥4%', expected: '≥5% of the universe up ≥4% today', note: 'Stockbee-style breadth thrust. Threshold is a practitioner reading, not part of the source rule.' },
  { id: 'breadthAbove20', label: 'Breadth: above 20-DMA', expected: '≥50% of the universe above its 20-DMA', note: 'Short-term participation gauge.' },
  { id: 'breadthAbove50', label: 'Breadth: above 50-DMA', expected: '≥50% of the universe above its 50-DMA', note: 'T2108-style intermediate participation gauge.' },
  { id: 'newHighsVsLows', label: 'New 52-week highs vs lows', expected: 'More 52-week highs than lows', note: 'Stockbee breadth: expansion of new highs confirms leadership.' },
  { id: 'indexStructure', label: 'Dow / Weinstein structure', expected: 'Index makes a new 20-day high with breadth above 50%', note: 'Higher high with broad sector participation; sector indices are not stored, so breadth is the proxy.' },
];

const HYPE_NOTE =
  'Not used: Elliott wave, Gann, harmonics, astrology, candlestick patterns and signal groups — no reliable evidence for these rules, so they are not scored.';

function checkResult(id, status, actual) {
  return { id, status, actual: actual == null ? null : String(actual) };
}

function computeBreadth(barsMap) {
  const out = {
    symbols: 0,
    up4: 0,
    up4Pct: null,
    above20: 0,
    above20Pct: null,
    above50: 0,
    above50Pct: null,
    newHighs52: 0,
    newLows52: 0,
    eligible20: 0,
    eligible50: 0,
    eligible52: 0,
    asOf: null,
  };
  if (!barsMap || typeof barsMap.entries !== 'function') return out;
  let asOf = null;
  for (const [, raw] of barsMap) {
    const bars = normalizeBars(raw);
    const n = bars.length;
    if (!n) continue;
    out.symbols++;
    const last = bars[n - 1];
    if (asOf == null || last.t > asOf) asOf = last.t;
    if (n >= 2) {
      const prev = bars[n - 2];
      if (prev.c > 0 && (last.c - prev.c) / prev.c >= 0.04) out.up4++;
    }
    const closes = bars.map(b => b.c);
    if (n >= 20) {
      out.eligible20++;
      const s20 = sma(closes, 20);
      if (s20 != null && last.c > s20) out.above20++;
    }
    if (n >= 50) {
      out.eligible50++;
      const s50 = sma(closes, 50);
      if (s50 != null && last.c > s50) out.above50++;
    }
    if (n >= 200) {
      out.eligible52++;
      const prior = bars.slice(0, n - 1).filter(b => b.t >= last.t - 365 * DAY_MS);
      if (prior.length >= 200) {
        let hi = -Infinity;
        let lo = Infinity;
        for (const b of prior) {
          if (b.h > hi) hi = b.h;
          if (b.l < lo) lo = b.l;
        }
        if (last.h > hi) out.newHighs52++;
        if (last.l < lo) out.newLows52++;
      }
    }
  }
  out.up4Pct = out.symbols ? round2((out.up4 / out.symbols) * 100) : null;
  out.above20Pct = out.eligible20 ? round2((out.above20 / out.eligible20) * 100) : null;
  out.above50Pct = out.eligible50 ? round2((out.above50 / out.eligible50) * 100) : null;
  out.asOf = asOf != null ? new Date(asOf).toISOString().slice(0, 10) : null;
  return out;
}

function followThroughCheck(bars) {
  const n = bars.length;
  if (n < 12) return checkResult('followThroughDay', 'na', `Needs at least 12 daily bars (has ${n})`);
  let lowIdx = -1;
  for (let i = n - 1; i >= Math.max(9, n - 30); i--) {
    let min = Infinity;
    for (let j = Math.max(0, i - 9); j <= i; j++) min = Math.min(min, bars[j].c);
    if (bars[i].c <= min) {
      lowIdx = i;
      break;
    }
  }
  if (lowIdx < 0) return checkResult('followThroughDay', 'na', 'No correction low identified in the last 30 sessions');
  const rallyDay = n - lowIdx;
  const last = bars[n - 1];
  const prev = bars[n - 2];
  const chg = prev.c > 0 ? ((last.c - prev.c) / prev.c) * 100 : null;
  const volUp = last.v > prev.v;
  const base = `Rally attempt day ${rallyDay}; last session ${pct1(chg)} on ${volUp ? 'higher' : 'lower'} volume`;
  if (rallyDay >= 4 && rallyDay <= 7) {
    if (chg != null && chg >= 1.5 && volUp) {
      return checkResult('followThroughDay', 'pass', `FTD confirmed ${dateOf(last.t)}: day ${rallyDay} of the rally, ${pct1(chg)} on higher volume`);
    }
    return checkResult('followThroughDay', 'fail', `${base} — FTD needs ≥1.5% on higher volume`);
  }
  if (rallyDay > 7) return checkResult('followThroughDay', 'fail', `${base} — FTD window (days 4–7) passed without confirmation`);
  return checkResult('followThroughDay', 'fail', `${base} — too early for an FTD (days 4–7)`);
}

function distributionCheck(bars) {
  const n = bars.length;
  if (n < 27) return checkResult('distributionDays', 'na', `Needs at least 27 daily bars (has ${n})`);
  const start = Math.max(1, n - 25);
  let count = 0;
  for (let i = start; i < n; i++) {
    const prev = bars[i - 1];
    const chg = prev.c > 0 ? ((bars[i].c - prev.c) / prev.c) * 100 : 0;
    if (chg <= -0.2 && bars[i].v > prev.v) count++;
  }
  const sessions = n - start;
  return checkResult(
    'distributionDays',
    count >= 4 ? 'fail' : 'pass',
    `${count} distribution day${count === 1 ? '' : 's'} in the last ${sessions} sessions`
  );
}

function breadthCheck(id, breadth, count, pct, expectedPct, label, baseKey) {
  if (!breadth || !breadth.symbols || breadth.symbols < 50) {
    return checkResult(id, 'na', 'Universe breadth needs at least 50 symbols with stored bars');
  }
  const value = breadth[pct];
  if (value == null) return checkResult(id, 'na', 'Breadth base unavailable');
  const base = (baseKey && breadth[baseKey]) || breadth.symbols;
  return checkResult(id, value >= expectedPct ? 'pass' : 'fail', `${breadth[count]} of ${base} (${value}%) — ${label}`);
}

function computeRegimeChecks(rawBenchmark, breadth) {
  const bars = normalizeBars(rawBenchmark);
  const n = bars.length;
  const closes = bars.map(b => b.c);
  const last = n ? bars[n - 1] : null;
  const checks = [];

  if (n >= 200 && last) {
    const s200 = sma(closes, 200);
    if (s200 != null && s200 > 0) {
      const gap = ((last.c - s200) / s200) * 100;
      checks.push(checkResult('index200dma', last.c > s200 ? 'pass' : 'fail', `Nifty 500 ${round2(last.c)} vs 200-DMA ${round2(s200)} (${pct1(gap)})`));
    } else {
      checks.push(checkResult('index200dma', 'na', '200-DMA unavailable'));
    }
  } else {
    checks.push(checkResult('index200dma', 'na', `Needs 200 benchmark bars (has ${n})`));
  }

  checks.push(followThroughCheck(bars));
  checks.push(distributionCheck(bars));
  checks.push(breadthCheck('breadthUp4', breadth, 'up4', 'up4Pct', 5, 'up ≥4% today', 'symbols'));
  checks.push(breadthCheck('breadthAbove20', breadth, 'above20', 'above20Pct', 50, 'above 20-DMA', 'eligible20'));
  checks.push(breadthCheck('breadthAbove50', breadth, 'above50', 'above50Pct', 50, 'above 50-DMA', 'eligible50'));

  if (breadth && breadth.eligible52 > 0) {
    const pass = breadth.newHighs52 > breadth.newLows52;
    checks.push(checkResult('newHighsVsLows', pass ? 'pass' : 'fail', `${breadth.newHighs52} new 52-week highs vs ${breadth.newLows52} new lows`));
  } else {
    checks.push(checkResult('newHighsVsLows', 'na', 'Needs 200 daily bars per symbol for the 52-week test'));
  }

  if (n >= 21 && last) {
    let hi20 = -Infinity;
    for (let i = n - 21; i < n - 1; i++) hi20 = Math.max(hi20, bars[i].h);
    const newHigh = last.c > hi20;
    const breadthOk = breadth && breadth.above50Pct != null && breadth.above50Pct >= 50;
    const status = newHigh && breadthOk ? 'pass' : 'fail';
    checks.push(checkResult(
      'indexStructure',
      status,
      `Nifty 500 ${round2(last.c)} vs prior 20D high ${round2(hi20)}; breadth above 50-DMA ${breadth && breadth.above50Pct != null ? pct1(breadth.above50Pct) : '—'}`
    ));
  } else {
    checks.push(checkResult('indexStructure', 'na', `Needs 21 benchmark bars (has ${n})`));
  }

  return checks;
}

function twelveOneReturn(bars) {
  const n = bars.length;
  if (!n) return null;
  const lastT = bars[n - 1].t;
  const startTarget = lastT - 365 * DAY_MS;
  const endTarget = lastT - 30 * DAY_MS;
  let startBar = null;
  let endBar = null;
  for (const b of bars) {
    if (b.t <= startTarget) startBar = b;
    else break;
  }
  if (!startBar && bars[0].t <= lastT - 350 * DAY_MS) startBar = bars[0];
  for (const b of bars) {
    if (b.t <= endTarget) endBar = b;
    else break;
  }
  if (!startBar || !endBar || endBar.t <= startBar.t || startBar.c <= 0) return null;
  return ((endBar.c - startBar.c) / startBar.c) * 100;
}

function highTightFlagResult(bars, facts) {
  const n = bars.length;
  if (n < 45) return checkResult('highTightFlag', 'na', `Needs ~45 daily bars (has ${n})`);
  let peakIdx = -1;
  let peak = -Infinity;
  for (let i = n - 1; i >= Math.max(0, n - 60); i--) {
    if (bars[i].c > peak) {
      peak = bars[i].c;
      peakIdx = i;
    }
  }
  if (peakIdx < 28) return checkResult('highTightFlag', 'na', 'Not enough history before the flagpole peak');
  let base = Infinity;
  for (let i = Math.max(0, peakIdx - 56); i <= peakIdx - 28; i++) base = Math.min(base, bars[i].c);
  const gainPct = base > 0 ? ((peak / base) - 1) * 100 : null;
  const sessionsSincePeak = n - 1 - peakIdx;
  const last = bars[n - 1];
  const pullbackPct = ((peak - last.c) / peak) * 100;
  const recent5 = bars.slice(Math.max(0, n - 5)).map(b => b.v);
  const prePeak15 = bars.slice(Math.max(0, peakIdx - 14), peakIdx + 1).map(b => b.v);
  const recentAvg = avg(recent5);
  const preAvg = avg(prePeak15);
  const volDry = recentAvg != null && preAvg != null && recentAvg < preAvg;
  const volRatio = num(facts && facts.volumeRatio20);
  const breakout = last.c > peak && volRatio != null && volRatio >= 1.5;
  const setup =
    gainPct != null && gainPct >= 90 && gainPct <= 120 &&
    sessionsSincePeak >= 15 && sessionsSincePeak <= 25 &&
    pullbackPct >= 10 && pullbackPct <= 25 && volDry;
  const parts = [
    `flagpole ${pct1(gainPct)} in 4–8 weeks`,
    `pullback ${pct1(pullbackPct)} over ${sessionsSincePeak} sessions`,
    volDry ? 'volume drying up' : 'volume not drying up',
  ];
  if (breakout) parts.push('breakout above flag high on ≥1.5× volume');
  else if (last.c > peak) parts.push('above flag high but volume <1.5× average');
  return checkResult('highTightFlag', setup || breakout ? 'pass' : 'fail', parts.join('; '));
}

function cupHandleResult(bars, facts) {
  const n = bars.length;
  if (n < 70) return checkResult('cupHandle', 'na', `Needs ~70 daily bars (has ${n})`);
  const start = Math.max(0, n - 325);
  let cupHigh = -Infinity;
  let cupHighIdx = -1;
  for (let i = start; i < n - 10; i++) {
    if (bars[i].h > cupHigh) {
      cupHigh = bars[i].h;
      cupHighIdx = i;
    }
  }
  if (cupHighIdx < 0) return checkResult('cupHandle', 'na', 'Cup high not available');
  let cupLow = Infinity;
  let cupLowIdx = -1;
  for (let i = cupHighIdx + 1; i < n; i++) {
    if (bars[i].l < cupLow) {
      cupLow = bars[i].l;
      cupLowIdx = i;
    }
  }
  if (cupLowIdx < 0 || cupHigh <= 0) return checkResult('cupHandle', 'na', 'Cup low not available');
  const depthPct = ((cupHigh - cupLow) / cupHigh) * 100;
  const declineSessions = cupLowIdx - cupHighIdx;
  const last = bars[n - 1];
  const recoveryPct = cupHigh > cupLow ? ((last.c - cupLow) / (cupHigh - cupLow)) * 100 : null;
  const within10 = last.c >= 0.9 * cupHigh;
  const handleLen = Math.min(10, n - cupLowIdx - 1);
  let handleHigh = -Infinity;
  let handleLow = Infinity;
  for (let i = n - handleLen; i < n; i++) {
    handleHigh = Math.max(handleHigh, bars[i].h);
    handleLow = Math.min(handleLow, bars[i].l);
  }
  const handleDepthPct = handleHigh > 0 ? ((handleHigh - handleLow) / handleHigh) * 100 : null;
  const volRatio = num(facts && facts.volumeRatio20);
  const breakout = last.c > handleHigh && volRatio != null && volRatio >= 1.4;
  const pass =
    depthPct >= 12 && depthPct <= 35 &&
    declineSessions >= 35 &&
    within10 && recoveryPct != null && recoveryPct >= 60 &&
    handleLen >= 5 && handleHigh < cupHigh && handleDepthPct != null && handleDepthPct <= 10;
  const actual = `cup depth ${pct1(depthPct)} over ${declineSessions} sessions; recovery ${pct1(recoveryPct)} of the cup; handle depth ${pct1(handleDepthPct)} over ${handleLen} sessions${breakout ? '; handle breakout on ≥1.4× volume' : ''}`;
  return checkResult('cupHandle', pass ? 'pass' : 'fail', actual);
}

function computeStockChecks(rawBars, rawFacts, opts = {}) {
  const bars = normalizeBars(rawBars);
  const benchmark = normalizeBars(opts.benchmarkBars);
  const facts = rawFacts && rawFacts.barsCount ? rawFacts : computeSwingFacts(bars, benchmark);
  const f = opts.fundamentals || {};
  const n = bars.length;
  const last = n ? bars[n - 1] : null;
  const prev = n > 1 ? bars[n - 2] : null;
  const checks = [];
  const add = (id, status, actual) => checks.push(checkResult(id, status, actual));

  const close = num(facts.close);
  const high52 = num(facts.high52);
  const volumeRatio20 = num(facts.volumeRatio20);
  const sma50 = num(facts.sma50);
  const sma200 = num(facts.sma200);
  const sma10 = n >= 10 ? sma(bars.map(b => b.c), 10) : null;
  const dayChangePct = last && prev && prev.c > 0 ? ((last.c - prev.c) / prev.c) * 100 : null;
  const rangePos = last && last.h > last.l ? (last.c - last.l) / (last.h - last.l) : null;
  const gapPct = last && prev && prev.c > 0 ? ((last.o - prev.c) / prev.c) * 100 : null;

  if (sma200 != null && close != null) {
    add('tsmom', close > sma200 ? 'pass' : 'fail', `close ${round2(close)} vs 200-DMA ${round2(sma200)}`);
  } else {
    add('tsmom', 'na', `needs 200 daily bars (has ${facts.barsCount || n})`);
  }

  const stock121 = twelveOneReturn(bars);
  const bench121 = benchmark.length ? twelveOneReturn(benchmark) : null;
  if (stock121 == null) {
    add('xsmom12_1', 'na', 'needs 12 months of stored daily bars');
  } else if (bench121 == null) {
    add('xsmom12_1', 'na', `12-1 return ${pct1(stock121)}; benchmark 12-1 unavailable`);
  } else {
    add('xsmom12_1', stock121 > bench121 ? 'pass' : 'fail', `stock ${pct1(stock121)} vs Nifty 500 ${pct1(bench121)}`);
  }

  if (close != null && high52 != null && high52 > 0) {
    add('high52proximity', close >= 0.95 * high52 ? 'pass' : 'fail', `close ${round2(close)} vs 0.95 × 52W high ${round2(0.95 * high52)} (${pct1(((close - high52) / high52) * 100)} from high)`);
  } else {
    add('high52proximity', 'na', '52-week high needs 200 daily bars');
  }

  if (close != null && num(facts.pivotHigh20Prev) != null) {
    add('high20', close > facts.pivotHigh20Prev ? 'pass' : 'fail', `close ${round2(close)} vs prior 20D high ${round2(facts.pivotHigh20Prev)}`);
  } else {
    add('high20', 'na', 'prior 20-day high unavailable');
  }

  if (num(facts.return6MPct) != null && num(facts.benchmarkReturn6MPct) != null) {
    add('rs6m', facts.return6MPct > facts.benchmarkReturn6MPct ? 'pass' : 'fail', `stock ${pct1(facts.return6MPct)} vs Nifty 500 ${pct1(facts.benchmarkReturn6MPct)}`);
  } else {
    add('rs6m', 'na', '6-month benchmark history unavailable');
  }

  if (num(facts.weeklyClose) != null && num(facts.weeklySma30) != null && num(facts.weeklySma30FourWeeksAgo) != null) {
    const pass = facts.weeklyClose > facts.weeklySma30 && facts.weeklySma30 > facts.weeklySma30FourWeeksAgo;
    add('stage2', pass ? 'pass' : 'fail', `weekly close ${round2(facts.weeklyClose)} vs 30W MA ${round2(facts.weeklySma30)}; MA 4W ago ${round2(facts.weeklySma30FourWeeksAgo)}`);
  } else {
    add('stage2', 'na', 'needs 34 weekly bars');
  }

  if (close != null && num(facts.pivotHigh50Prev) != null && volumeRatio20 != null) {
    add('livermorePivot', close > facts.pivotHigh50Prev && volumeRatio20 > 1 ? 'pass' : 'fail', `close ${round2(close)} vs prior 50D high ${round2(facts.pivotHigh50Prev)}; volume ${round2(volumeRatio20)}× avg20`);
  } else {
    add('livermorePivot', 'na', 'prior 50-day high or volume average unavailable');
  }

  if (close != null && num(facts.pivotHigh20Prev) != null && high52 != null && volumeRatio20 != null) {
    const pass = close > facts.pivotHigh20Prev && close >= 0.9 * high52 && volumeRatio20 > 2;
    add('darvasBox', pass ? 'pass' : 'fail', `close ${round2(close)} vs 20D high ${round2(facts.pivotHigh20Prev)}; vs 0.90 × 52W high ${round2(0.9 * high52)}; volume ${round2(volumeRatio20)}× avg20`);
  } else {
    add('darvasBox', 'na', '20-day high, 52-week high or volume average unavailable');
  }

  if (num(facts.atr14) != null && num(facts.atr14Prev20) != null && close != null && sma50 != null && high52 != null && num(facts.volume) != null && num(facts.volumeAvg50Prev) != null) {
    const pass = facts.atr14 < facts.atr14Prev20 && close > sma50 && close >= 0.85 * high52 && facts.volume < facts.volumeAvg50Prev;
    add('vcp', pass ? 'pass' : 'fail', `ATR ${round2(facts.atr14)} vs ${round2(facts.atr14Prev20)}; close vs 50-DMA ${round2(sma50)}; close vs 0.85 × 52W high ${round2(0.85 * high52)}; volume ${facts.volume} vs 50D avg ${Math.round(facts.volumeAvg50Prev)}`);
  } else {
    add('vcp', 'na', 'ATR, moving averages or volume history unavailable');
  }

  if (n >= 12 && last && prev && sma10 != null && sma50 != null) {
    const downVols = [];
    for (let i = n - 11; i <= n - 2; i++) {
      if (bars[i].c < bars[i - 1].c) downVols.push(bars[i].v);
    }
    const maxDownVol = downVols.length ? Math.max(...downVols) : null;
    const near10 = Math.abs(last.c - sma10) / sma10 <= 0.02;
    const near50 = Math.abs(last.c - sma50) / sma50 <= 0.02;
    const up = last.c > prev.c;
    const pass = up && maxDownVol != null && last.v > maxDownVol && (near10 || near50);
    add('pocketPivot', pass ? 'pass' : 'fail', `up day ${up ? 'yes' : 'no'}; volume ${last.v} vs max down-day volume ${maxDownVol == null ? '—' : maxDownVol}; close vs 10-DMA ${round2(sma10)} / 50-DMA ${round2(sma50)}`);
  } else {
    add('pocketPivot', 'na', 'needs 12 daily bars and 10/50-DMA history');
  }

  checks.push(highTightFlagResult(bars, facts));

  if (n >= 35) {
    const window = bars.slice(Math.max(0, n - 65));
    let baseHigh = -Infinity;
    let baseLow = Infinity;
    for (const b of window) {
      if (b.h > baseHigh) baseHigh = b.h;
      if (b.l < baseLow) baseLow = b.l;
    }
    const depthPct = baseHigh > 0 ? ((baseHigh - baseLow) / baseHigh) * 100 : null;
    const within5 = last.c >= 0.95 * baseHigh;
    let prior10High = -Infinity;
    for (let i = n - 11; i < n - 1; i++) prior10High = Math.max(prior10High, bars[i].h);
    const breakout = last.c > prior10High;
    const volOk = breakout
      ? volumeRatio20 != null && volumeRatio20 >= 1.4
      : num(facts.volumeAvg20Prev) != null && last.v < facts.volumeAvg20Prev;
    const pass = depthPct != null && depthPct <= 15 && within5 && volOk;
    add('flatBase', pass ? 'pass' : 'fail', `base depth ${pct1(depthPct)} over ${window.length} sessions; close vs base high ${round2(baseHigh)}; ${breakout ? `breakout volume ${round2(volumeRatio20)}× avg20` : 'volume dry-up check'}`);
  } else {
    add('flatBase', 'na', 'needs 35 daily bars');
  }

  checks.push(cupHandleResult(bars, facts));

  if (last && prev) {
    const trigger = (gapPct != null && gapPct >= 4) || (dayChangePct != null && dayChangePct >= 4);
    const pass = trigger && volumeRatio20 != null && volumeRatio20 >= 5 && rangePos != null && rangePos >= 0.75;
    add('episodicPivot', pass ? 'pass' : 'fail', `gap ${pct1(gapPct)}; day ${pct1(dayChangePct)}; volume ${round2(volumeRatio20)}× avg20; close at ${rangePos == null ? '—' : pct1(rangePos * 100)} of range`);
  } else {
    add('episodicPivot', 'na', 'needs at least 2 daily bars');
  }

  if (n >= 22) {
    let hi10 = -Infinity;
    let lo10 = Infinity;
    for (let i = n - 11; i < n - 1; i++) {
      hi10 = Math.max(hi10, bars[i].h);
      lo10 = Math.min(lo10, bars[i].l);
    }
    const rangePct = lo10 > 0 ? ((hi10 - lo10) / lo10) * 100 : null;
    const pass = dayChangePct != null && dayChangePct >= 4 && volumeRatio20 != null && volumeRatio20 >= 2 && rangePct != null && rangePct <= 10;
    add('momentumBurst4', pass ? 'pass' : 'fail', `day ${pct1(dayChangePct)}; volume ${round2(volumeRatio20)}× avg20; prior 10D range ${pct1(rangePct)}`);
  } else {
    add('momentumBurst4', 'na', 'needs 22 daily bars');
  }

  if (n >= 3) {
    let gapIdx = -1;
    for (let i = n - 1; i >= Math.max(1, n - 6); i--) {
      const g = bars[i - 1].c > 0 ? ((bars[i].o - bars[i - 1].c) / bars[i - 1].c) * 100 : null;
      if (g != null && g >= 2) {
        gapIdx = i;
        break;
      }
    }
    if (gapIdx < 0) {
      add('gapHold', 'fail', 'no gap-up ≥2% in the last 5 sessions');
    } else {
      const gapFloor = bars[gapIdx - 1].c;
      let held = true;
      for (let i = gapIdx + 1; i < n; i++) if (bars[i].c < gapFloor) held = false;
      const sessionsHeld = n - 1 - gapIdx;
      const gap = bars[gapIdx - 1].c > 0 ? ((bars[gapIdx].o - bars[gapIdx - 1].c) / bars[gapIdx - 1].c) * 100 : null;
      const pass = held && sessionsHeld >= 2;
      add('gapHold', pass ? 'pass' : 'fail', `gap ${pct1(gap)} on ${dateOf(bars[gapIdx].t)}; held ${sessionsHeld} session${sessionsHeld === 1 ? '' : 's'} above ${round2(gapFloor)}`);
    }
  } else {
    add('gapHold', 'na', 'needs at least 3 daily bars');
  }

  add('resultGap', 'na', 'earnings/result dates are not stored; check the results calendar manually');
  add('earningsSurprise', 'na', 'SUE and analyst revisions are not collected');

  add('fnoBuildUp', 'na', 'F&O open interest and rollover data are not collected');
  add('fnoBan', 'na', 'NSE F&O ban list is not collected');
  add('bulkBlock', 'na', 'bulk/block deal data are not collected');
  add('shortDelivery', 'na', 'short-delivery data are not collected');
  add('indexInclusion', 'na', 'index inclusion data are not collected');

  const peg = num(f.pegRatio);
  const profit3 = num(f.profitGrowth3Pct);
  const sales3 = num(f.salesGrowth3Pct);
  const roe = num(f.roePct);
  const roce = num(f.rocePct);
  const debt = num(f.debtToEquity);
  const earningsYield = num(f.earningsYieldPct);
  const mcap = num(f.marketCapCr);

  if (profit3 != null && sales3 != null && roe != null) {
    add('canslim', profit3 >= 25 && sales3 >= 20 && roe >= 15 ? 'pass' : 'fail', `profit growth ${pct1(profit3)}; sales growth ${pct1(sales3)}; ROE ${pct1(roe)}`);
  } else {
    add('canslim', 'na', 'fundamental snapshot missing growth/ROE fields');
  }
  add('driehaus', 'na', 'quarterly earnings acceleration is not collected');
  if (peg != null) {
    add('lynchPeg', peg > 0 && peg < 1 ? 'pass' : 'fail', `PEG ${round2(peg)}`);
  } else {
    add('lynchPeg', 'na', 'PEG unavailable');
  }
  add('fisher', 'na', 'qualitative scuttlebutt checks are manual');
  if (roe != null && debt != null) {
    add('buffett', roe >= 15 && debt <= 1 ? 'pass' : 'fail', `ROE ${pct1(roe)}; debt/equity ${round2(debt)}`);
  } else {
    add('buffett', 'na', 'ROE or debt/equity unavailable');
  }
  if (earningsYield != null && roce != null) {
    add('greenblatt', earningsYield >= 6 && roce >= 20 ? 'pass' : 'fail', `earnings yield ${pct1(earningsYield)}; ROCE ${pct1(roce)}`);
  } else {
    add('greenblatt', 'na', 'earnings yield or ROCE unavailable');
  }
  if (profit3 != null && roe != null && peg != null && debt != null) {
    add('qglp', profit3 >= 20 && roe >= 15 && peg > 0 && peg < 1 && debt <= 1 ? 'pass' : 'fail', `profit growth ${pct1(profit3)}; ROE ${pct1(roe)}; PEG ${round2(peg)}; debt/equity ${round2(debt)}`);
  } else {
    add('qglp', 'na', 'growth, ROE, PEG or debt/equity unavailable');
  }
  if (mcap != null && sales3 != null && profit3 != null && roe != null) {
    add('smile', mcap <= 5000 && sales3 >= 20 && profit3 >= 20 && roe >= 15 ? 'pass' : 'fail', `market cap ₹${round2(mcap)} Cr; sales ${pct1(sales3)}; profit ${pct1(profit3)}; ROE ${pct1(roe)}`);
  } else {
    add('smile', 'na', 'market cap or growth/ROE fields unavailable');
  }
  if (profit3 != null && roe != null && peg != null) {
    add('indianGurus', profit3 >= 25 && roe >= 20 && peg < 1.5 ? 'pass' : 'fail', `profit growth ${pct1(profit3)}; ROE ${pct1(roe)}; PEG ${round2(peg)}`);
  } else {
    add('indianGurus', 'na', 'growth, ROE or PEG unavailable');
  }

  add('pead', 'na', 'earnings dates and surprises are not collected');
  add('multiFactor', 'na', 'cross-sectional multi-factor ranking is not computed');

  const summary = { pass: 0, fail: 0, na: 0 };
  for (const c of checks) summary[c.status] = (summary[c.status] || 0) + 1;
  return { checks, summary };
}

module.exports = {
  STOCK_GROUPS,
  STOCK_CHECK_CATALOG,
  REGIME_CHECK_CATALOG,
  HYPE_NOTE,
  computeBreadth,
  computeRegimeChecks,
  computeStockChecks,
};
