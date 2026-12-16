// ── India charge model ────────────────────────────────────────────────────────
// Pure unit tests: no DB, no network. Values are hand-computed from the
// documented statutory rates so any silent rate/rounding drift breaks the build.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const charges = require('../src/services/charges');

const CHARGE_ENV_KEYS = [
  'CHARGE_MODEL_ENABLED',
  'CHARGE_BROKERAGE_DELIVERY_PCT',
  'CHARGE_BROKERAGE_DELIVERY_FLAT',
  'CHARGE_BROKERAGE_INTRADAY_PCT',
  'CHARGE_BROKERAGE_INTRADAY_CAP',
  'CHARGE_STT_DELIVERY_PCT',
  'CHARGE_STT_INTRADAY_SELL_PCT',
  'CHARGE_EXCHANGE_NSE_PCT',
  'CHARGE_EXCHANGE_BSE_PCT',
  'CHARGE_SEBI_PCT',
  'CHARGE_GST_PCT',
  'CHARGE_STAMP_DELIVERY_BUY_PCT',
  'CHARGE_STAMP_INTRADAY_SELL_PCT',
  'CHARGE_DP_PER_SELL',
];

let savedEnv;

beforeEach(() => {
  savedEnv = {};
  for (const key of CHARGE_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of CHARGE_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('computeCharges — delivery', () => {
  test('buy 100 @ 1000 matches hand-computed statutory totals', () => {
    const c = charges.computeCharges({
      side: 'buy', product: 'delivery', exchange: 'NSE',
      quantity: 100, price: 1000,
    });

    assert.equal(c.turnover, 100000);
    assert.equal(c.brokerage, 0);        // discount-broker delivery default
    assert.equal(c.stt, 100);            // 0.1% both sides
    assert.equal(c.exchangeTxn, 2.97);   // NSE 0.00297%
    assert.equal(c.sebi, 0.1);           // 0.0001%
    assert.equal(c.gst, 0.55);           // 18% of (0 + 2.97 + 0.10) = 0.5526
    assert.equal(c.stampDuty, 15);       // 0.015% buy side
    assert.equal(c.dpCharge, 0);
    assert.equal(c.total, 118.62);
    assert.equal(c.currency, 'INR');
  });

  test('sell 100 @ 1100 includes DP charge, no stamp duty', () => {
    const c = charges.computeCharges({
      side: 'sell', product: 'delivery', exchange: 'NSE',
      quantity: 100, price: 1100,
    });

    assert.equal(c.stt, 110);
    assert.equal(c.exchangeTxn, 3.27);   // 110000 × 0.00297% = 3.267
    assert.equal(c.sebi, 0.11);
    assert.equal(c.gst, 0.61);           // 18% of (0 + 3.27 + 0.11) = 0.6084
    assert.equal(c.stampDuty, 0);
    assert.equal(c.dpCharge, 15.93);     // ₹13.5 + 18% GST
    assert.equal(c.total, 129.92);
  });

  test('BSE uses the higher exchange transaction rate', () => {
    const c = charges.computeCharges({
      side: 'buy', product: 'delivery', exchange: 'BSE',
      quantity: 100, price: 1000,
    });

    assert.equal(c.exchange, 'BSE');
    assert.equal(c.exchangeTxn, 3.75);   // 0.00375%
    assert.equal(c.gst, 0.69);           // 18% of (0 + 3.75 + 0.10) = 0.693
    assert.equal(c.total, 119.54);
  });
});

describe('computeCharges — intraday', () => {
  test('buy 500 @ 200 uses capped ₹20 brokerage, no STT/stamp', () => {
    const c = charges.computeCharges({
      side: 'buy', product: 'intraday', exchange: 'NSE',
      quantity: 500, price: 200,
    });

    assert.equal(c.turnover, 100000);
    assert.equal(c.brokerage, 20);       // 0.03% = 30 → capped at 20
    assert.equal(c.stt, 0);
    assert.equal(c.stampDuty, 0);
    assert.equal(c.exchangeTxn, 2.97);
    assert.equal(c.sebi, 0.1);
    assert.equal(c.gst, 4.15);           // 18% of (20 + 2.97 + 0.10) = 4.1526
    assert.equal(c.dpCharge, 0);
    assert.equal(c.total, 27.22);
  });

  test('sell 500 @ 202 applies sell-side STT and stamp duty', () => {
    const c = charges.computeCharges({
      side: 'sell', product: 'intraday', exchange: 'NSE',
      quantity: 500, price: 202,
    });

    assert.equal(c.brokerage, 20);
    assert.equal(c.stt, 25.25);          // 101000 × 0.025%
    assert.equal(c.exchangeTxn, 3);      // 101000 × 0.00297% = 2.9997
    assert.equal(c.sebi, 0.1);
    assert.equal(c.gst, 4.16);           // 18% of (20 + 3.00 + 0.10) = 4.158
    assert.equal(c.stampDuty, 3.03);     // 101000 × 0.003%
    assert.equal(c.dpCharge, 0);
    assert.equal(c.total, 55.54);
  });
});

describe('charge allocation / net P&L helpers', () => {
  test('allocates entry charges to the shares sold', () => {
    assert.equal(charges.allocateBuyCharges(118.62, 40, 100), 47.45);
    assert.equal(charges.allocateBuyCharges(118.62, 100, 100), 118.62);
    assert.equal(charges.allocateBuyCharges(118.62, 1, 3), 39.54);
  });

  test('no recorded entry charges → zero allocation (never invented)', () => {
    assert.equal(charges.allocateBuyCharges(null, 10, 100), 0);
    assert.equal(charges.allocateBuyCharges(undefined, 10, 100), 0);
  });

  test('allocation is clamped and guards impossible inputs', () => {
    assert.equal(charges.allocateBuyCharges(100, 150, 100), 100);
    assert.equal(charges.allocateBuyCharges(100, 10, 0), 0);
    assert.equal(charges.allocateBuyCharges(100, -1, 100), 0);
  });

  test('net sell P&L subtracts both sell charges and entry allocation', () => {
    assert.equal(charges.netSellPnl({
      grossPnl: 10000, sellCharges: 129.92, buyChargeAllocation: 118.62,
    }), 9751.46);

    assert.equal(charges.netSellPnl({
      grossPnl: -500, sellCharges: 55.54, buyChargeAllocation: 0,
    }), -555.54);
  });
});

describe('computeCharges — validation and overrides', () => {
  test('rejects invalid side, product, quantity and price', () => {
    assert.throws(() => charges.computeCharges({ side: 'hold', quantity: 1, price: 1 }), /side/);
    assert.throws(() => charges.computeCharges({ side: 'buy', product: 'mtf', quantity: 1, price: 1 }), /product/);
    assert.throws(() => charges.computeCharges({ side: 'buy', quantity: 0, price: 10 }), /quantity/);
    assert.throws(() => charges.computeCharges({ side: 'buy', quantity: 10, price: 0 }), /price/);
  });

  test('total always equals the rounded sum of its items', () => {
    for (const side of ['buy', 'sell']) {
      for (const product of ['delivery', 'intraday']) {
        const c = charges.computeCharges({ side, product, quantity: 37, price: 412.35 });
        const sum = charges.round2(
          c.brokerage + c.stt + c.exchangeTxn + c.sebi + c.gst + c.stampDuty + c.dpCharge
        );
        assert.equal(c.total, sum, `${side}/${product} total mismatch`);
      }
    }
  });

  test('env overrides change the model deterministically', () => {
    process.env.CHARGE_DP_PER_SELL = '0';
    process.env.CHARGE_STT_DELIVERY_PCT = '0.05';

    const c = charges.computeCharges({
      side: 'sell', product: 'delivery', exchange: 'NSE',
      quantity: 100, price: 1000,
    });

    assert.equal(c.dpCharge, 0);
    assert.equal(c.stt, 50);
    assert.equal(c.rates.dpPerSell, 0);
  });

  test('CHARGE_MODEL_ENABLED is parsed strictly', () => {
    assert.equal(charges.chargesEnabled(), false);
    process.env.CHARGE_MODEL_ENABLED = 'true';
    assert.equal(charges.chargesEnabled(), true);
    process.env.CHARGE_MODEL_ENABLED = '1';
    assert.equal(charges.chargesEnabled(), false);
    process.env.CHARGE_MODEL_ENABLED = 'TRUE';
    assert.equal(charges.chargesEnabled(), true);
  });
});
