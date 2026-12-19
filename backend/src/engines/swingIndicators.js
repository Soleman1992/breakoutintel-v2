/**
 * swingIndicators.js — pure technical calculations for the swing scanners.
 *
 * Bars: oldest -> newest, shape { t (ms), o, h, l, c, v }.
 * Every calculation returns null when there is not enough valid history;
 * no partial-window averages are silently substituted for a full period.
 */

'use strict';

const DAY_MS = 24 * 3600 * 1000;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function optionalNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeBars(bars) {
  if (!Array.isArray(bars)) return [];
  const out = [];
  for (const b of bars) {
    if (!b) continue;
    const t = Number(b.t);
    const c = Number(b.c);
    if (!Number.isFinite(t) || !Number.isFinite(c) || c <= 0) continue;
    const open = optionalNum(b.o) ?? c;
    const highRaw = optionalNum(b.h) ?? c;
    const lowRaw = optionalNum(b.l) ?? c;
    const v = optionalNum(b.v);
    out.push({
      t,
      o: open,
      h: Math.max(highRaw, c, open),
      l: Math.min(lowRaw, c, open),
      c,
      v: v == null ? 0 : Math.max(0, v),
    });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

function sma(values, period) {
  if (!Array.isArray(values) || period < 1 || values.length < period) return null;
  const slice = values.slice(values.length - period);
  let sum = 0;
  for (const v of slice) {
    if (!Number.isFinite(v)) return null;
    sum += v;
  }
  return sum / period;
}

function smaAtOffset(values, period, offset) {
  if (!Array.isArray(values) || offset < 0 || values.length < period + offset) return null;
  return sma(values.slice(0, values.length - offset), period);
}

function atrSeries(bars, period = 14) {
  const n = bars.length;
  const out = new Array(n).fill(null);
  if (n <= period) return out;
  const tr = new Array(n).fill(null);
  for (let i = 1; i < n; i++) {
    const b = bars[i];
    const prev = bars[i - 1];
    tr[i] = Math.max(b.h - b.l, Math.abs(b.h - prev.c), Math.abs(b.l - prev.c));
  }
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let atr = sum / period;
  out[period] = atr;
  for (let i = period + 1; i < n; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    out[i] = atr;
  }
  return out;
}

function rsiWilderSeries(closes, period = 2) {
  const n = closes.length;
  const out = new Array(n).fill(null);
  if (n <= period || period < 1) return out;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gainSum += d;
    else lossSum += -d;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  const rsi = (g, l) => {
    if (l === 0) return g === 0 ? 50 : 100;
    if (g === 0) return 0;
    return 100 - 100 / (1 + g / l);
  };
  out[period] = rsi(avgGain, avgLoss);
  for (let i = period + 1; i < n; i++) {
    const d = closes[i] - closes[i - 1];
    const gain = d > 0 ? d : 0;
    const loss = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = rsi(avgGain, avgLoss);
  }
  return out;
}

function trailingRange(bars, days = 365) {
  if (!bars.length) return null;
  const lastT = bars[bars.length - 1].t;
  const windowBars = bars.filter(b => b.t >= lastT - days * DAY_MS);
  if (windowBars.length < 200) return { high: null, low: null, bars: windowBars.length };
  let high = -Infinity;
  let low = Infinity;
  for (const b of windowBars) {
    if (b.h > high) high = b.h;
    if (b.l < low) low = b.l;
  }
  return { high, low, bars: windowBars.length };
}

function trailingReturnPct(bars, days = 182) {
  if (!bars.length) return null;
  const last = bars[bars.length - 1];
  const target = last.t - days * DAY_MS;
  if (bars[0].t > target) return null;
  let base = null;
  for (const b of bars) {
    if (b.t <= target) base = b;
    else break;
  }
  if (!base || !Number.isFinite(base.c) || base.c <= 0) return null;
  return ((last.c - base.c) / base.c) * 100;
}

function avgVolumePrev(bars, period) {
  if (bars.length < period + 1) return null;
  const slice = bars.slice(bars.length - 1 - period, bars.length - 1);
  let sum = 0;
  for (const b of slice) sum += b.v;
  return sum / period;
}

function highestHighPrior(bars, period) {
  if (bars.length < period + 1) return null;
  const slice = bars.slice(bars.length - 1 - period, bars.length - 1);
  let high = -Infinity;
  for (const b of slice) if (b.h > high) high = b.h;
  return high;
}

function aggregateWeekly(bars) {
  const weeks = new Map();
  for (const b of bars) {
    const ist = new Date(b.t + 19800000);
    const day = ist.getUTCDay();
    const diff = (day + 6) % 7; // Monday = 0
    const monday = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - diff);
    let w = weeks.get(monday);
    if (!w) {
      w = { t: monday, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      weeks.set(monday, w);
    } else {
      w.h = Math.max(w.h, b.h);
      w.l = Math.min(w.l, b.l);
      w.c = b.c;
      w.v += b.v;
    }
  }
  return [...weeks.values()].sort((a, b) => a.t - b.t);
}

/**
 * Mechanical cup-with-handle reading from normalized daily bars.
 *
 * Cup high = highest high before the last 10 sessions (up to ~325 back).
 * Cup low  = lowest low after the cup high.
 * Handle   = the last 5–10 sessions after the cup low (today included).
 * Breakout = close above the prior handle high (excluding today) on
 *            volume >= 1.4x the prior 20-session average.
 *
 * Returns null when there are fewer than 70 bars or no usable cup high/low.
 */
function cupHandleSetup(bars, volumeRatio20) {
  const n = Array.isArray(bars) ? bars.length : 0;
  if (n < 70) return null;
  const start = Math.max(0, n - 325);
  let cupHigh = -Infinity;
  let cupHighIdx = -1;
  for (let i = start; i < n - 10; i++) {
    if (bars[i].h > cupHigh) {
      cupHigh = bars[i].h;
      cupHighIdx = i;
    }
  }
  if (cupHighIdx < 0 || !(cupHigh > 0)) return null;
  let cupLow = Infinity;
  let cupLowIdx = -1;
  for (let i = cupHighIdx + 1; i < n; i++) {
    if (bars[i].l < cupLow) {
      cupLow = bars[i].l;
      cupLowIdx = i;
    }
  }
  if (cupLowIdx < 0) return null;

  const last = bars[n - 1];
  const handleLength = Math.min(10, Math.max(0, n - cupLowIdx - 1));
  let handleHigh = null;
  let handleLow = null;
  if (handleLength >= 1) {
    handleHigh = -Infinity;
    handleLow = Infinity;
    for (let i = n - handleLength; i < n; i++) {
      if (bars[i].h > handleHigh) handleHigh = bars[i].h;
      if (bars[i].l < handleLow) handleLow = bars[i].l;
    }
  }
  const priorHandleLength = Math.min(handleLength - 1, n - cupLowIdx - 2);
  let priorHandleHigh = null;
  if (priorHandleLength >= 1) {
    priorHandleHigh = -Infinity;
    for (let i = n - 1 - priorHandleLength; i < n - 1; i++) {
      if (bars[i].h > priorHandleHigh) priorHandleHigh = bars[i].h;
    }
  }

  const depthPct = ((cupHigh - cupLow) / cupHigh) * 100;
  const declineSessions = cupLowIdx - cupHighIdx;
  const recoveryPct = cupHigh > cupLow ? ((last.c - cupLow) / (cupHigh - cupLow)) * 100 : null;
  const handleDepthPct = handleHigh != null && handleHigh > 0 ? ((handleHigh - handleLow) / handleHigh) * 100 : null;
  const within10Pct = last.c >= 0.9 * cupHigh;
  const volRatio = num(volumeRatio20);
  const breakout = priorHandleHigh != null && last.c > priorHandleHigh && volRatio != null && volRatio >= 1.4;
  const pass =
    depthPct >= 12 && depthPct <= 35 &&
    declineSessions >= 35 &&
    within10Pct && recoveryPct != null && recoveryPct >= 60 &&
    handleLength >= 5 && handleHigh != null && handleHigh < cupHigh &&
    handleDepthPct != null && handleDepthPct <= 10;

  return {
    pass,
    cupHigh,
    cupHighIdx,
    cupLow,
    cupLowIdx,
    cupDepthPct: depthPct,
    cupDeclineSessions: declineSessions,
    cupRecoveryPct: recoveryPct,
    within10Pct,
    handleLength,
    handleHigh,
    handleLow,
    handleDepthPct,
    priorHandleHigh,
    breakout,
  };
}

/**
 * Compute all swing facts used by the scanner definitions.
 * @param {Array} rawBars stock daily bars (at least ~300 recommended)
 * @param {Array} rawBenchmark benchmark daily bars (optional)
 */
function computeSwingFacts(rawBars, rawBenchmark) {
  const bars = normalizeBars(rawBars);
  const bench = normalizeBars(rawBenchmark);
  const n = bars.length;
  const facts = {
    barsCount: n,
    lastBarDate: n ? new Date(bars[n - 1].t).toISOString().slice(0, 10) : null,
    close: n ? bars[n - 1].c : null,
    prevClose: n > 1 ? bars[n - 2].c : null,
    dayOpen: n ? bars[n - 1].o : null,
    dayHigh: n ? bars[n - 1].h : null,
    dayLow: n ? bars[n - 1].l : null,
    volume: n ? bars[n - 1].v : null,

    sma50: null,
    sma150: null,
    sma200: null,
    sma200Prev1M: null,
    sma200Rising1M: null,
    high52: null,
    low52: null,
    return6MPct: null,
    benchmarkReturn6MPct: null,
    relativeStrength6MPct: null,
    volumeAvg20Prev: null,
    volumeAvg50Prev: null,
    volumeRatio20: null,
    pivotHigh50Prev: null,
    pivotHigh20Prev: null,
    atr14: null,
    atr14Prev20: null,
    atr14ChangePct: null,
    rsi2: null,

    cupHigh: null,
    cupLow: null,
    cupDepthPct: null,
    cupDeclineSessions: null,
    cupRecoveryPct: null,
    handleLength: null,
    handleHigh: null,
    handleLow: null,
    handleDepthPct: null,
    cupBreakout: null,

    weeklyBarsCount: 0,
    weeklyClose: null,
    weeklyPrevClose: null,
    weeklySma30: null,
    weeklySma30PrevWeek: null,
    weeklySma30FourWeeksAgo: null,
    weeklyVolume: null,
    weeklyAvgVolume30Prev: null,
    weeklyVolumeRatio30: null,
    weeklyDate: null,
  };

  if (!n) return facts;

  const closes = bars.map(b => b.c);
  facts.sma50 = sma(closes, 50);
  facts.sma150 = sma(closes, 150);
  facts.sma200 = sma(closes, 200);
  facts.sma200Prev1M = smaAtOffset(closes, 200, 21);
  if (facts.sma200 != null && facts.sma200Prev1M != null) {
    facts.sma200Rising1M = facts.sma200 > facts.sma200Prev1M;
  }

  const range = trailingRange(bars, 365);
  facts.high52 = range ? range.high : null;
  facts.low52 = range ? range.low : null;

  facts.return6MPct = trailingReturnPct(bars, 182);
  facts.benchmarkReturn6MPct = bench.length ? trailingReturnPct(bench, 182) : null;
  if (facts.return6MPct != null && facts.benchmarkReturn6MPct != null) {
    facts.relativeStrength6MPct = facts.return6MPct - facts.benchmarkReturn6MPct;
  }

  facts.volumeAvg20Prev = avgVolumePrev(bars, 20);
  facts.volumeAvg50Prev = avgVolumePrev(bars, 50);
  if (facts.volumeAvg20Prev != null && facts.volumeAvg20Prev > 0) {
    facts.volumeRatio20 = facts.volume / facts.volumeAvg20Prev;
  }
  facts.pivotHigh50Prev = highestHighPrior(bars, 50);
  facts.pivotHigh20Prev = highestHighPrior(bars, 20);

  const atr = atrSeries(bars, 14);
  facts.atr14 = atr[n - 1];
  facts.atr14Prev20 = n - 1 - 20 >= 0 ? atr[n - 1 - 20] : null;
  if (facts.atr14 != null && facts.atr14Prev20 != null && facts.atr14Prev20 > 0) {
    facts.atr14ChangePct = ((facts.atr14 - facts.atr14Prev20) / facts.atr14Prev20) * 100;
  }

  const rsi = rsiWilderSeries(closes, 2);
  facts.rsi2 = rsi[n - 1];

  const cup = cupHandleSetup(bars, facts.volumeRatio20);
  if (cup) {
    facts.cupHigh = cup.cupHigh;
    facts.cupLow = cup.cupLow;
    facts.cupDepthPct = cup.cupDepthPct;
    facts.cupDeclineSessions = cup.cupDeclineSessions;
    facts.cupRecoveryPct = cup.cupRecoveryPct;
    facts.handleLength = cup.handleLength;
    facts.handleHigh = cup.handleHigh;
    facts.handleLow = cup.handleLow;
    facts.handleDepthPct = cup.handleDepthPct;
    facts.cupBreakout = cup.breakout;
  }

  const weekly = aggregateWeekly(bars);
  const wc = weekly.map(w => w.c);
  const wn = weekly.length;
  facts.weeklyBarsCount = wn;
  if (wn) {
    facts.weeklyDate = new Date(weekly[wn - 1].t).toISOString().slice(0, 10);
    facts.weeklyClose = weekly[wn - 1].c;
    facts.weeklyPrevClose = wn > 1 ? weekly[wn - 2].c : null;
    facts.weeklyVolume = weekly[wn - 1].v;
    facts.weeklySma30 = sma(wc, 30);
    facts.weeklySma30PrevWeek = wn >= 31 ? sma(wc.slice(0, wn - 1), 30) : null;
    facts.weeklySma30FourWeeksAgo = wn >= 34 ? sma(wc.slice(0, wn - 4), 30) : null;
    if (wn >= 31) {
      const priorVols = weekly.slice(wn - 31, wn - 1).map(w => w.v);
      const avg = priorVols.reduce((a, b) => a + b, 0) / priorVols.length;
      if (avg > 0) {
        facts.weeklyAvgVolume30Prev = avg;
        facts.weeklyVolumeRatio30 = facts.weeklyVolume / avg;
      }
    }
  }

  return facts;
}

module.exports = {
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
  cupHandleSetup,
  computeSwingFacts,
};
