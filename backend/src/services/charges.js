/**
 * charges.js — Indian equity transaction charges (delivery / intraday)
 *
 * Model defaults reflect a discount broker (₹0 delivery brokerage, ₹20 intraday
 * cap) and standard NSE rates. Every rate is env-overridable because brokerage
 * plans, exchange slabs and state stamp duties differ — the point is that the
 * math is explicit, auditable and never silently assumed.
 *
 * Used only when CHARGE_MODEL_ENABLED=true; otherwise trades keep gross values
 * (charge columns stay NULL = "not computed", never zero).
 */

'use strict';

const num = (name, def) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) ? v : def;
};

const pct = (name, defPct) => num(name, defPct) / 100;

function rates() {
  return {
    brokerageDeliveryPct:   pct('CHARGE_BROKERAGE_DELIVERY_PCT', 0),
    brokerageDeliveryFlat:  num('CHARGE_BROKERAGE_DELIVERY_FLAT', 0),
    brokerageIntradayPct:   pct('CHARGE_BROKERAGE_INTRADAY_PCT', 0.03),
    brokerageIntradayCap:   num('CHARGE_BROKERAGE_INTRADAY_CAP', 20),
    sttDeliveryPct:         pct('CHARGE_STT_DELIVERY_PCT', 0.1),
    sttIntradaySellPct:     pct('CHARGE_STT_INTRADAY_SELL_PCT', 0.025),
    exchangeNsePct:         pct('CHARGE_EXCHANGE_NSE_PCT', 0.00297),
    exchangeBsePct:         pct('CHARGE_EXCHANGE_BSE_PCT', 0.00375),
    sebiPct:                pct('CHARGE_SEBI_PCT', 0.0001),
    gstPct:                 pct('CHARGE_GST_PCT', 18),
    stampDeliveryBuyPct:    pct('CHARGE_STAMP_DELIVERY_BUY_PCT', 0.015),
    stampIntradaySellPct:   pct('CHARGE_STAMP_INTRADAY_SELL_PCT', 0.003),
    dpPerSell:              num('CHARGE_DP_PER_SELL', 15.93),
  };
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Proportional allocation of entry charges to the shares being sold.
 * Charges accumulated on a position cover the shares still held, so on each
 * partial exit only the sold fraction leaves with the shares.
 *
 * @param {number|null} remaining  — charges_buy_total currently on the position
 * @param {number} sharesSold
 * @param {number} sharesHeld     — quantity before this sell
 * @returns {number} allocation (0 when no recorded entry charges)
 */
function allocateBuyCharges(remaining, sharesSold, sharesHeld) {
  if (remaining == null) return 0;
  const held = Number(sharesHeld);
  if (!Number.isFinite(held) || held <= 0) return 0;
  const sold = Number(sharesSold);
  if (!Number.isFinite(sold) || sold <= 0) return 0;
  const alloc = Number(remaining) * (sold / held);
  return round2(Math.min(Math.max(alloc, 0), Number(remaining)));
}

/**
 * Net realized P&L for one sell: gross − sell-side charges − allocated entry
 * charges. Callers only use this when the charge model is enabled.
 */
function netSellPnl({ grossPnl, sellCharges = 0, buyChargeAllocation = 0 }) {
  return round2(Number(grossPnl) - Number(sellCharges) - Number(buyChargeAllocation));
}

function chargesEnabled() {
  return String(process.env.CHARGE_MODEL_ENABLED || '').toLowerCase() === 'true';
}

/**
 * Compute itemized charges for one side of one trade.
 *
 * @param {Object} t
 * @param {'buy'|'sell'} t.side
 * @param {'delivery'|'intraday'} [t.product='delivery']
 * @param {'NSE'|'BSE'|string} [t.exchange='NSE']
 * @param {number} t.quantity  — shares (must be > 0)
 * @param {number} t.price     — per-share price (must be > 0)
 * @returns {{turnover:number, brokerage:number, stt:number, exchangeTxn:number,
 *            sebi:number, gst:number, stampDuty:number, dpCharge:number,
 *            total:number, currency:string, side:string, product:string,
 *            exchange:string, rates:Object}}
 */
function computeCharges(t = {}) {
  const side     = String(t.side || '').toLowerCase();
  const product  = String(t.product || 'delivery').toLowerCase();
  const exchange = String(t.exchange || 'NSE').toUpperCase();
  const qty      = Number(t.quantity);
  const price    = Number(t.price);

  if (side !== 'buy' && side !== 'sell') throw new Error("side must be 'buy' or 'sell'");
  if (product !== 'delivery' && product !== 'intraday') {
    throw new Error("product must be 'delivery' or 'intraday'");
  }
  if (!Number.isFinite(qty) || qty <= 0)     throw new Error('quantity must be greater than 0');
  if (!Number.isFinite(price) || price <= 0) throw new Error('price must be greater than 0');

  const r        = rates();
  const turnover = qty * price;

  // Brokerage — discount-broker defaults; flat/pct configurable.
  let brokerage;
  if (product === 'delivery') {
    brokerage = turnover * r.brokerageDeliveryPct + r.brokerageDeliveryFlat;
  } else {
    brokerage = Math.min(turnover * r.brokerageIntradayPct, r.brokerageIntradayCap);
  }
  brokerage = round2(Math.max(0, brokerage));

  // STT — delivery: 0.1% both sides; intraday: 0.025% sell only.
  const stt = round2(
    product === 'delivery'
      ? turnover * r.sttDeliveryPct
      : (side === 'sell' ? turnover * r.sttIntradaySellPct : 0)
  );

  // Exchange transaction charges.
  const exchangePct = exchange === 'BSE' ? r.exchangeBsePct : r.exchangeNsePct;
  const exchangeTxn = round2(turnover * exchangePct);

  // SEBI turnover fee.
  const sebi = round2(turnover * r.sebiPct);

  // GST on brokerage + exchange + SEBI (statutory).
  const gst = round2((brokerage + exchangeTxn + sebi) * r.gstPct);

  // Stamp duty — delivery: buy side; intraday: sell side.
  const stampDuty = round2(
    product === 'delivery'
      ? (side === 'buy' ? turnover * r.stampDeliveryBuyPct : 0)
      : (side === 'sell' ? turnover * r.stampIntradaySellPct : 0)
  );

  // DP charge — delivery sells only, per sell transaction (₹13.5 + GST).
  const dpCharge = round2(
    product === 'delivery' && side === 'sell' ? r.dpPerSell : 0
  );

  const total = round2(
    brokerage + stt + exchangeTxn + sebi + gst + stampDuty + dpCharge
  );

  return {
    turnover:    round2(turnover),
    brokerage,
    stt,
    exchangeTxn,
    sebi,
    gst,
    stampDuty,
    dpCharge,
    total,
    currency:    'INR',
    side,
    product,
    exchange,
    rates:       r,
  };
}

module.exports = {
  computeCharges,
  chargesEnabled,
  round2,
  allocateBuyCharges,
  netSellPnl,
  // exported for tests / documentation
  _rates: rates,
};
