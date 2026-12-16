// ── BarStore (symbol_bars) ────────────────────────────────────────────────────
// Pure unit tests with a fake pg pool: no live database required. They pin the
// two things that have caused silent data bugs elsewhere: IST date derivation
// and honest handling of missing/invalid bars.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const BarStore = require('../src/services/barStore');

function fakeDb(handler) {
  const db = {
    calls: [],
    query: async (sql, params) => {
      db.calls.push({ sql, params });
      return handler(sql, params);
    },
  };
  return db;
}

describe('BarStore.getDaily', () => {
  test('returns null without a database', async () => {
    const store = new BarStore(null);
    assert.equal(store.isEnabled(), false);
    assert.equal(await store.getDaily('RELIANCE'), null);
  });

  test('returns oldest→newest numeric bars and uppercases the symbol', async () => {
    const db = fakeDb(async () => ({
      rows: [
        { d: '2026-12-12', open: '101.5', high: '103', low: '100', close: '102', volume: '12345' },
        { d: '2026-12-11', open: '100',   high: '102', low: '99',  close: '101', volume: '11111' },
      ],
    }));
    const store = new BarStore(db);
    const bars = await store.getDaily('reliance.ns', 10);

    assert.equal(bars.length, 2);
    assert.equal(bars[0].c, 101);
    assert.equal(bars[1].c, 102);
    assert.equal(bars[0].v, 11111);
    assert.equal(bars[0].t, Date.parse('2026-12-11T00:00:00Z'));
    assert.equal(db.calls[0].params[0], 'RELIANCE');
    assert.equal(db.calls[0].params[1], 10);
  });

  test('returns null when the table is empty', async () => {
    const store = new BarStore(fakeDb(async () => ({ rows: [] })));
    assert.equal(await store.getDaily('TCS'), null);
  });

  test('a failing query returns null and opens the circuit', async () => {
    const store = new BarStore(fakeDb(async () => { throw new Error('db down'); }));
    assert.equal(await store.getDaily('TCS'), null);
    // Next call must skip the DB entirely (no second query).
    const callsBefore = store.db.calls;
    await store.getDaily('INFY');
    assert.equal(store.db.calls.length, callsBefore.length);
  });
});

describe('BarStore.upsertDaily', () => {
  test('writes only valid bars, deduped by IST trade date', async () => {
    const db = fakeDb(async () => ({ rows: [] }));
    const store = new BarStore(db);

    const written = await store.upsertDaily('infy.ns', [
      { t: Date.UTC(2026, 11, 11, 10), o: 100, h: 102, l: 99, c: 101, v: 1000 },
      { t: Date.UTC(2026, 11, 11, 12), o: 100, h: 103, l: 99, c: 102, v: 1200 }, // same IST date
      { t: Date.UTC(2026, 11, 12, 10), o: 102, h: 104, l: 101, c: 103, v: 900 },
      { t: Date.UTC(2026, 11, 12, 10), o: 0, h: 0, l: 0, c: 0, v: 0 },         // invalid
      { t: NaN, o: 1, h: 1, l: 1, c: 1, v: 1 },                                 // invalid
    ]);

    assert.equal(written, 2);
    assert.equal(db.calls.length, 1);
    const [sql, params] = [db.calls[0].sql, db.calls[0].params];
    assert.match(sql, /INSERT INTO symbol_bars/);
    assert.match(sql, /ON CONFLICT \(symbol, trade_date\)/);
    assert.equal(params[0], 'INFY');
    assert.equal(params[2], 100);
    assert.equal(params[3], 103);   // high of the later duplicate
    assert.equal(params[5], 102);   // the later duplicate wins
    assert.equal(params.filter(p => p === 'INFY').length, 2);
  });

  test('no writes for an empty/invalid batch', async () => {
    const db = fakeDb(async () => ({ rows: [] }));
    const store = new BarStore(db);
    assert.equal(await store.upsertDaily('TCS', []), 0);
    assert.equal(await store.upsertDaily('TCS', [{ t: NaN }]), 0);
    assert.equal(db.calls.length, 0);
  });
});

describe('BarStore.getDailyMany', () => {
  test('returns an empty Map without a database or with no usable symbols', async () => {
    assert.equal((await new BarStore(null).getDailyMany(['TCS'])).size, 0);
    const db = fakeDb(async () => ({ rows: [] }));
    const store = new BarStore(db);
    assert.equal((await store.getDailyMany([])).size, 0);
    assert.equal((await store.getDailyMany(['', null, '.NS'])).size, 0);
    assert.equal(db.calls.length, 0);
  });

  test('dedupes/normalizes symbols, caps limit and maps rows per symbol oldest→newest', async () => {
    const db = fakeDb(async (sql, params) => {
      assert.match(sql, /ROW_NUMBER\(\) OVER \(PARTITION BY symbol ORDER BY trade_date DESC\)/);
      assert.match(sql, /WHERE rn <= \$2/);
      return {
        rows: [
          { symbol: 'INFY', d: '2026-12-10', open: '1500', high: '1520', low: '1490', close: '1510', volume: '100' },
          { symbol: 'RELIANCE', d: '2026-12-10', open: '2900', high: '2920', low: '2880', close: '2910', volume: null },
          { symbol: 'RELIANCE', d: '2026-12-11', open: '2910', high: '2950', low: '2900', close: '2930', volume: '250' },
        ],
      };
    });
    const store = new BarStore(db);
    const map = await store.getDailyMany(['reliance.ns', 'RELIANCE', 'infy', '', null], 5000);
    assert.deepEqual(db.calls[0].params, [['RELIANCE', 'INFY'], 1000]);
    assert.equal(map.size, 2);
    assert.equal(map.get('INFY').length, 1);
    assert.deepEqual(map.get('INFY')[0], {
      t: Date.parse('2026-12-10T00:00:00Z'), o: 1500, h: 1520, l: 1490, c: 1510, v: 100,
    });
    assert.equal(map.get('RELIANCE').length, 2);
    assert.equal(map.get('RELIANCE')[0].c, 2910);
    assert.equal(map.get('RELIANCE')[0].v, 0);
    assert.equal(map.get('RELIANCE')[1].c, 2930);
    assert.ok(map.get('RELIANCE')[0].t < map.get('RELIANCE')[1].t);
  });

  test('passes a small limit through and omits symbols with no rows', async () => {
    const db = fakeDb(async () => ({ rows: [] }));
    const store = new BarStore(db);
    const map = await store.getDailyMany(['TCS'], 2);
    assert.equal(map.size, 0);
    assert.deepEqual(db.calls[0].params, [['TCS'], 2]);
  });

  test('a failing bulk query returns an empty Map and opens the circuit', async () => {
    const db = fakeDb(async () => { throw new Error('db down'); });
    const store = new BarStore(db);
    const first = await store.getDailyMany(['TCS']);
    assert.equal(first.size, 0);
    assert.equal(db.calls.length, 1);
    const second = await store.getDailyMany(['INFY']);
    assert.equal(second.size, 0);
    assert.equal(db.calls.length, 1);
  });
});

describe('BarStore.freshness', () => {
  test('reports latest date and age', async () => {
    const latest = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const store = new BarStore(fakeDb(async () => ({
      rows: [{ latest, symbols: 998, bars: 250000 }],
    })));
    const f = await store.freshness();
    assert.equal(f.ok, true);
    assert.equal(f.latest, latest);
    assert.equal(f.symbols, 998);
    assert.equal(f.bars, 250000);
    assert.ok(f.ageDays >= 2);
  });

  test('reports failure honestly when the table is missing', async () => {
    const store = new BarStore(fakeDb(async () => { throw new Error('relation "symbol_bars" does not exist'); }));
    const f = await store.freshness();
    assert.equal(f.ok, false);
    assert.match(f.error, /symbol_bars/);
  });
});
