/**
 * riskSizing.js — Phase 3
 *
 * Two deterministic calculators:
 *   1. positionSize()        — how many shares fit a rupee risk budget.
 *   2. suggestTrailingStop() — an ATR trail from the highest high since entry.
 *
 * Both are pure and long-only (delivery equity). Nothing here is advice: the
 * user supplies the stop, the module only does the arithmetic. The trailing-stop
 * suggestion is NEVER written automatically — the UI must show it and the user
 * applies it explicitly through the normal position update endpoint.
 */

'use strict';

const T = require('../holdings/technicals');

const DEFAULT_ATR_PERIOD = 14;
const DEFAULT_ATR_MULTIPLE = 2.5;
const DEFAULT_MAX_POSITION_PCT = 25;
const FALLBACK_LOOKBACK_BARS = 60;

function enabled() {
  return String(process.env.RISK_TOOLS_ENABLED || '').toLowerCase() === 'true';
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function invalid(message) {
  const e = new Error(message);
  e.code = 'INVALID_INPUT';
  return e;
}

/**
 * Risk-based position sizing.
 *
 * @param {object} p
 * @param {number} p.capital        — total account capital (₹)
 * @param {number} p.riskPct        — % of capital risked to the stop
 * @param {number} p.entry          — planned entry price (₹)
 * @param {number} p.stop           — stop-loss price (₹), must be below entry
 * @param {number} [p.target]       — optional target price (₹), for R:R
 * @param {number} [p.maxPositionPct=25] — cap on position value as % of capital
 */
function positionSize({ capital, riskPct, entry, stop, target = null, maxPositionPct = DEFAULT_MAX_POSITION_PCT } = {}) {
  const c  = Number(capital);
  const rp = Number(riskPct);
  const en = Number(entry);
  const st = Number(stop);
  const tg = target == null || target === '' ? null : Number(target);
  const mp = maxPositionPct == null || maxPositionPct === '' ? DEFAULT_MAX_POSITION_PCT : Number(maxPositionPct);

  if (!Number.isFinite(c) || c <= 0)  throw invalid('Capital must be a positive number.');
  if (!Number.isFinite(rp) || rp <= 0 || rp > 100) throw invalid('Risk % must be between 0 and 100.');
  if (!Number.isFinite(en) || en <= 0) throw invalid('Entry price must be a positive number.');
  if (!Number.isFinite(st) || st <= 0) throw invalid('Stop price must be a positive number.');
  if (st >= en) throw invalid('Stop must be below entry for a long position.');
  if (tg !== null && (!Number.isFinite(tg) || tg <= en)) {
    throw invalid('Target must be above entry (optional).');
  }
  if (!Number.isFinite(mp) || mp <= 0 || mp > 100) {
    throw invalid('Max position % must be between 0 and 100.');
  }

  const riskPerShare = en - st;
  const riskBudget   = (c * rp) / 100;
  const rawShares    = Math.floor(riskBudget / riskPerShare);
  const maxShares    = Math.floor(((c * mp) / 100) / en);
  const shares       = Math.max(0, Math.min(rawShares, maxShares));
  const cappedByPositionCap = rawShares > maxShares;

  const positionValue = shares * en;
  const riskAmount    = shares * riskPerShare;
  const rewardAmount  = tg !== null ? shares * (tg - en) : null;

  return {
    shares,
    riskPerShare:   round2(riskPerShare),
    riskBudget:     round2(riskBudget),
    riskAmount:     round2(riskAmount),
    actualRiskPct:  c > 0 ? round2((riskAmount / c) * 100) : null,
    positionValue:  round2(positionValue),
    positionPct:    c > 0 ? round2((positionValue / c) * 100) : null,
    maxPositionPct: mp,
    cappedByPositionCap,
    rewardAmount:   rewardAmount === null ? null : round2(rewardAmount),
    rewardRisk:     tg !== null ? round2((tg - en) / riskPerShare) : null,
    warning: shares === 0
      ? 'The risk budget is smaller than one share at this stop distance, or the position cap allows zero shares.'
      : null,
  };
}

/**
 * ATR trailing-stop suggestion.
 *
 * The trail is `highestHighSinceEntry - atrMultiple * ATR`. It ratchets: when a
 * stop is already higher than the trail, that (tighter) stop is recommended and
 * the action is "keep" — a trailing stop must never move down.
 *
 * @param {object} p
 * @param {Array}  p.bars          — daily bars {t,o,h,l,c,v}
 * @param {string} [p.buyDate]     — ISO date; trail high starts here
 * @param {number} [p.currentStop] — stored stop-loss (null when unset)
 * @param {number} [p.lastPrice]   — latest traded price (optional)
 */
function suggestTrailingStop({
  bars = [], buyDate = null, currentStop = null, lastPrice = null,
  atrPeriod = DEFAULT_ATR_PERIOD, atrMultiple = DEFAULT_ATR_MULTIPLE,
} = {}) {
  const rawBars = Array.isArray(bars) ? bars : [];
  const clean   = T.cleanBars(rawBars).bars || [];
  const latestClose = lastPrice != null && Number.isFinite(Number(lastPrice))
    ? Number(lastPrice)
    : (clean.length ? Number(clean[clean.length - 1].c) : null);

  if (clean.length < atrPeriod + 1) {
    return {
      applicable: false,
      reason: 'insufficient_bars',
      barsUsed: clean.length,
      atr: null, atrMultiple,
      currentStop: currentStop == null ? null : round2(currentStop),
      suggestedStop: null, action: null, latestClose,
    };
  }

  const atr = T.atr(clean, atrPeriod);
  if (!Number.isFinite(atr) || atr <= 0) {
    return {
      applicable: false,
      reason: 'atr_unavailable',
      barsUsed: clean.length,
      atr: Number.isFinite(atr) ? round2(atr) : null, atrMultiple,
      currentStop: currentStop == null ? null : round2(currentStop),
      suggestedStop: null, action: null, latestClose,
    };
  }

  // Only bars on/after the buy date may set the high. Using pre-entry bars would
  // invent a profit that never existed for this trade.
  let window = clean;
  let windowStart = null;
  if (buyDate) {
    const buyStr = new Date(buyDate).toISOString().slice(0, 10);
    const since = clean.filter(b => new Date(b.t).toISOString().slice(0, 10) >= buyStr);
    if (!since.length) {
      return {
        applicable: false,
        reason: 'no_bars_since_entry',
        barsUsed: 0,
        atr: round2(atr), atrMultiple,
        currentStop: currentStop == null ? null : round2(currentStop),
        suggestedStop: null, action: null, latestClose,
      };
    }
    window = since;
    windowStart = buyStr;
  } else {
    window = clean.slice(-FALLBACK_LOOKBACK_BARS);
    windowStart = new Date(window[0].t).toISOString().slice(0, 10);
  }

  const highestHigh = Math.max(...window.map(b => Number(b.h)));
  const rawTrail    = Math.max(0, highestHigh - atrMultiple * atr);
  const stored      = currentStop == null || currentStop === '' ? null : Number(currentStop);

  // Never trail down: recommend the tighter of the computed trail and the stop
  // already in force.
  const suggestedStop = stored != null && Number.isFinite(stored)
    ? round2(Math.max(rawTrail, stored))
    : round2(rawTrail);

  let action;
  if (stored == null || !Number.isFinite(stored)) action = 'set_stop';
  else if (rawTrail > stored + 0.005)             action = 'raise';
  else                                            action = 'keep';

  const belowTrail = latestClose != null && latestClose < suggestedStop;

  return {
    applicable: true,
    reason: null,
    barsUsed: window.length,
    windowStart,
    atr: round2(atr),
    atrPeriod,
    atrMultiple,
    highestHigh: round2(highestHigh),
    latestClose: latestClose == null ? null : round2(latestClose),
    currentStop: stored == null || !Number.isFinite(stored) ? null : round2(stored),
    suggestedStop,
    rawTrail: round2(rawTrail),
    action: belowTrail ? 'below_trail' : action,
    trailAction: action,
    belowTrail,
    distancePct: latestClose != null && latestClose > 0
      ? round2(((latestClose - suggestedStop) / latestClose) * 100)
      : null,
    note: belowTrail
      ? 'Price is already below the trailing stop level. Review the exit rather than raising the stop.'
      : stored == null
        ? 'No stop recorded for this position.'
        : action === 'keep'
          ? 'Existing stop is at or above the trail — kept, because a trailing stop never moves down.'
          : 'The trail has moved above the current stop.',
  };
}

module.exports = {
  enabled,
  positionSize,
  suggestTrailingStop,
  round2,
  DEFAULT_ATR_PERIOD,
  DEFAULT_ATR_MULTIPLE,
  DEFAULT_MAX_POSITION_PCT,
};
