// ── Telegram digest ───────────────────────────────────────────────────────────
// Pure tests: formatting, filtering, config gating. No network calls are made.

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const tg = require('../src/services/telegramNotifier');

const KEYS = [
  'TELEGRAM_ENABLED', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'TELEGRAM_TOP_N',
];

let saved = {};
beforeEach(() => {
  saved = {};
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('Telegram config', () => {
  test('disabled unless explicitly true', () => {
    assert.equal(tg.enabled(), false);
    process.env.TELEGRAM_ENABLED = 'TRUE';
    assert.equal(tg.enabled(), true);
    process.env.TELEGRAM_ENABLED = '1';
    assert.equal(tg.enabled(), false);
  });

  test('configured requires both token and chat id', () => {
    process.env.TELEGRAM_ENABLED = 'true';
    assert.equal(tg.configStatus().configured, false);
    process.env.TELEGRAM_BOT_TOKEN = 'x';
    assert.equal(tg.configStatus().configured, false);
    process.env.TELEGRAM_CHAT_ID = 'y';
    assert.equal(tg.configStatus().configured, true);
    assert.equal(tg.configStatus().enabled, true);
  });

  test('top N is clamped to 1..25', () => {
    process.env.TELEGRAM_TOP_N = '999';
    assert.equal(tg.topN(), 25);
    process.env.TELEGRAM_TOP_N = '0';
    assert.equal(tg.topN(), 1);
    process.env.TELEGRAM_TOP_N = 'nonsense';
    assert.equal(tg.topN(), 10);
  });

  test('IST date is YYYY-MM-DD', () => {
    assert.match(tg.istDate(Date.UTC(2026, 11, 16, 12, 0, 0)), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(tg.istDate(Date.UTC(2026, 11, 16, 19, 0, 0)), '2026-12-17');
  });
});

describe('digest formatting', () => {
  test('normalises Redis and DB rows, drops non-S/A', () => {
    const rows = [
      { ticker: 'AAA', tier: 'S', consensusScore: 88, lastPrice: 100, direction: 'long' },
      { ticker: 'BBB', tier: 'A', consensus_score: '77', last_price: '50.5', direction: 'short' },
      { ticker: 'CCC', tier: 'B', consensusScore: 60, lastPrice: 10 },
      { tier: 'S', consensusScore: 90, lastPrice: 10 },
    ];
    const out = tg.normalizeTopSignals(rows, 10);
    assert.equal(out.length, 2);
    assert.deepEqual(out[0], {
      ticker: 'AAA', tier: 'S', score: 88, price: 100, direction: 'long', category: null,
    });
    assert.equal(out[1].score, 77);
    assert.equal(out[1].price, 50.5);
  });

  test('empty or non-S/A input produces no message at all', () => {
    assert.equal(tg.buildDigest({ signals: [] }), null);
    assert.equal(tg.buildDigest({ signals: [{ ticker: 'X', tier: 'B', score: 50, price: 10 }] }), null);
  });

  test('groups S before A and escapes HTML', () => {
    const text = tg.buildDigest({
      date: '2026-12-16',
      signals: [
        { ticker: 'A<B', tier: 'A', score: 70, price: 10.5, direction: 'long' },
        { ticker: 'M&M', tier: 'S', score: 90, price: 20, direction: 'short' },
      ],
      meta: { accepted: 2, universeSize: 980 },
    });

    assert.ok(text.indexOf('Tier S (1)') < text.indexOf('Tier A (1)'));
    assert.match(text, /M&amp;M/);
    assert.match(text, /A&lt;B/);
    assert.match(text, /score 90/);
    assert.match(text, /₹20\.00/);
    assert.match(text, /2 accepted · 980 evaluated/);
    assert.match(text, /2026-12-16/);
    assert.match(text, /Not investment advice/);
  });

  test('no secrets ever appear in the digest text', () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:SUPERSECRET';
    process.env.TELEGRAM_CHAT_ID = '999888';
    const text = tg.buildDigest({
      signals: [{ ticker: 'AAA', tier: 'S', score: 80, price: 100, direction: 'long' }],
    });
    assert.ok(!text.includes('SUPERSECRET'));
    assert.ok(!text.includes('999888'));
  });

  test('sendMessage refuses when not configured, without a network call', async () => {
    await assert.rejects(() => tg.sendMessage('hi'), /not configured/);
  });

  test('sendDailyDigest skips cleanly when disabled or unconfigured', async () => {
    const off = await tg.sendDailyDigest({});
    assert.equal(off.sent, false);
    assert.equal(off.reason, 'disabled');

    process.env.TELEGRAM_ENABLED = 'true';
    const unconfigured = await tg.sendDailyDigest({});
    assert.equal(unconfigured.sent, false);
    assert.equal(unconfigured.reason, 'not_configured');
  });
});
