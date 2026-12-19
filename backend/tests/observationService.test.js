'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const ObservationService = require('../src/services/observationService');

const NOW = Date.parse('2026-12-19T06:00:00Z');
const DAY = 86400000;

function iso(ms) { return new Date(ms).toISOString(); }

function bar(date, close) {
  return { t: Date.parse(`${date}T06:00:00Z`), o: close, h: close, l: close, c: close, v: 1000000 };
}

function fakeDb() {
  const state = { rows: [], nextId: 1, calls: [] };
  const db = {
    state,
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      state.calls.push({ sql: s, params });
      if (/^UPDATE stock_observations SET removed_at = expires_at WHERE symbol = \$1/.test(s)) {
        const [symbol, nowIso] = params;
        let n = 0;
        for (const r of state.rows) {
          if (r.symbol === symbol && r.removed_at == null && Date.parse(r.expires_at) <= Date.parse(nowIso)) {
            r.removed_at = r.expires_at;
            n++;
          }
        }
        return { rows: [], rowCount: n };
      }
      if (/^SELECT \* FROM stock_observations WHERE symbol = \$1/.test(s)) {
        const [symbol, nowIso] = params;
        const rows = state.rows
          .filter(r => r.symbol === symbol && r.removed_at == null && Date.parse(r.expires_at) > Date.parse(nowIso))
          .slice(0, 1);
        return { rows, rowCount: rows.length };
      }
      if (/^INSERT INTO stock_observations/.test(s)) {
        const [symbol, name, sector, source, sourceLabel, note, addedAt, entryDate, entryPrice,
          prevClose, entryChangePct, priceSource, trackingDays, maxDays, expiresAt] = params;
        const row = {
          id: state.nextId++, symbol, name, sector, source, source_label: sourceLabel,
          note, added_at: addedAt, entry_date: entryDate, entry_price: entryPrice,
          prev_close: prevClose, entry_change_pct: entryChangePct, price_source: priceSource,
          tracking_days: trackingDays, max_days: maxDays, expires_at: expiresAt, removed_at: null,
        };
        state.rows.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (/^UPDATE stock_observations SET removed_at = \$2::timestamptz WHERE id = \$1/.test(s)) {
        const [id, nowIso] = params;
        const row = state.rows.find(r => r.id === Number(id) && r.removed_at == null);
        if (!row) return { rows: [], rowCount: 0 };
        row.removed_at = nowIso;
        return { rows: [{ id: row.id, symbol: row.symbol }], rowCount: 1 };
      }
      if (/^SELECT DISTINCT symbol FROM stock_observations/.test(s)) {
        const [nowIso] = params;
        const symbols = [...new Set(state.rows
          .filter(r => r.removed_at == null && Date.parse(r.expires_at) > Date.parse(nowIso))
          .map(r => r.symbol))];
        return { rows: symbols.map(symbol => ({ symbol })), rowCount: symbols.length };
      }
      if (/^SELECT id, symbol, name/.test(s)) {
        const [nowIso] = params;
        const rows = state.rows
          .filter(r => r.removed_at == null && Date.parse(r.expires_at) > Date.parse(nowIso))
          .map(r => ({ ...r, entry_date: String(r.entry_date).slice(0, 10) }));
        return { rows, rowCount: rows.length };
      }
      throw new Error('Unexpected SQL: ' + s);
    },
  };
  return db;
}

function seedRow(overrides = {}) {
  return {
    id: overrides.id || 1,
    symbol: 'TCS',
    name: 'Tata Consultancy Services Limited',
    sector: 'IT',
    source: 'manual',
    source_label: 'Manual add',
    note: null,
    added_at: iso(NOW - DAY),
    entry_date: '2026-12-18',
    entry_price: 100,
    prev_close: 98,
    entry_change_pct: 2.04,
    price_source: 'bar',
    tracking_days: 15,
    max_days: 30,
    expires_at: iso(NOW + 29 * DAY),
    removed_at: null,
    ...overrides,
  };
}

function fakeBarStore(barsBySymbol = {}, opts = {}) {
  const calls = { getDaily: [], fetch: [], upsert: [] };
  return {
    calls,
    maxAgeDays: 4,
    async getDaily(symbol, limit) {
      calls.getDaily.push([symbol, limit]);
      const bars = barsBySymbol[symbol] || [];
      return bars.slice(-(limit || 260));
    },
    async getDailyMany(symbols, limit) {
      calls.getDailyMany = calls.getDailyMany || [];
      calls.getDailyMany.push([symbols, limit]);
      const m = new Map();
      for (const s of symbols) {
        const bars = barsBySymbol[s];
        if (bars && bars.length) m.set(s, bars.slice(-(limit || 260)));
      }
      return m;
    },
    async upsertDaily(symbol, bars, source) {
      calls.upsert.push([symbol, bars.length, source]);
      if (opts.upsertError) throw new Error(opts.upsertError);
      return Array.isArray(bars) ? bars.length : 0;
    },
  };
}

function service(opts = {}) {
  const db = opts.db === undefined ? fakeDb() : opts.db;
  return {
    db,
    svc: new ObservationService({
      db,
      market: opts.market === undefined ? null : opts.market,
      barStore: opts.barStore === undefined ? null : opts.barStore,
      fundamentals: opts.fundamentals || null,
      universeService: opts.universeService || null,
      now: () => NOW,
    }),
  };
}

const UNIVERSE_SMALL = [
  { sym: 'TCS', name: 'Tata Consultancy Services Limited', sector: 'IT' },
  { sym: 'INFY', name: 'Infosys Limited', sector: 'IT' },
  { sym: 'TATACHEM', name: 'Tata Chemicals Limited', sector: 'Chemicals' },
  { sym: 'TATAMOTORS', name: 'Tata Motors Limited', sector: 'Auto' },
  { sym: 'HDFCBANK', name: 'HDFC Bank Limited' },
];

function universeService(entries = UNIVERSE_SMALL) {
  return { async getUniverse() { return { entries }; } };
}

describe('ObservationService add', () => {
  test('captures entry price, prev close and entry change from stored bars', async () => {
    const bars = { TCS: [bar('2026-12-16', 99), bar('2026-12-17', 100), bar('2026-12-18', 102)] };
    const barStore = fakeBarStore(bars);
    const liveCalls = [];
    const market = {
      async _fetchYahooOHLCV(sym, interval, range) {
        liveCalls.push([sym, interval, range]);
        return [];
      },
    };
    const { svc, db } = service({ barStore, market, universeService: universeService() });
    const out = await svc.add({ symbol: 'tcs.ns', source: 'qglp-core', sourceLabel: 'QGLP Core', note: '  breakout  ' });

    assert.deepEqual(liveCalls, [['TCS.NS', '1d', '1mo']], 'add tries a live quote first for the freshest price');
    assert.equal(out.already, false);
    const it = out.item;
    assert.equal(it.symbol, 'TCS');
    assert.equal(it.name, 'Tata Consultancy Services Limited');
    assert.equal(it.sector, 'IT');
    assert.equal(it.source, 'qglp-core');
    assert.equal(it.sourceLabel, 'QGLP Core');
    assert.equal(it.note, 'breakout');
    assert.equal(it.entryPrice, 102);
    assert.equal(it.prevClose, 100);
    assert.equal(it.entryChangePct, 2);
    assert.equal(it.entryDate, '2026-12-18');
    assert.equal(it.priceSource, 'bar');
    assert.equal(it.trackingDays, 15);
    assert.equal(it.maxDays, 30);
    assert.equal(it.daysTracked, 0);
    assert.equal(it.daysLeft, 30);
    assert.equal(it.phase, 'primary');
    assert.equal(it.expiresAt, iso(NOW + 30 * DAY));
    assert.equal(barStore.calls.getDaily.length, 1);
    assert.equal(db.state.rows.length, 1);
    const ins = db.state.calls.find(c => /^INSERT/.test(c.sql));
    assert.equal(ins.params[0], 'TCS');
    assert.equal(ins.params[8], 102);
    assert.equal(ins.params[9], 100);
  });

  test('live quote on add wins over fresher stored preview bars (current price + previous close)', async () => {
    const stored = { TCS: [bar('2026-12-17', 100), bar('2026-12-18', 102)] };
    const barStore = fakeBarStore(stored);
    const live = [bar('2026-12-18', 102), { t: Date.parse('2026-12-19T04:00:00Z'), o: 103, h: 106, l: 102, c: 105.5, v: 500000 }];
    const market = { async _fetchYahooOHLCV() { return live; } };
    const { svc } = service({ barStore, market, universeService: universeService() });
    const out = await svc.add({ symbol: 'TCS' });
    assert.equal(out.item.entryPrice, 105.5);
    assert.equal(out.item.prevClose, 102);
    assert.equal(out.item.entryDate, '2026-12-19');
    assert.equal(out.item.entryChangePct, 3.43);
    assert.deepEqual(barStore.calls.upsert, [['TCS', 2, 'yahoo']]);
  });

  test('fetches live Yahoo bars and upserts when stored bars are missing or stale', async () => {
    const stale = { TCS: [bar('2026-11-20', 90), bar('2026-11-21', 91)] };
    const barStore = fakeBarStore(stale);
    const fetched = [bar('2026-12-17', 200), bar('2026-12-18', 210)];
    const fetchedCalls = [];
    const market = {
      async _fetchYahooOHLCV(sym, interval, range) {
        fetchedCalls.push([sym, interval, range]);
        return fetched;
      },
    };
    const { svc, db } = service({ barStore, market, universeService: universeService() });
    const out = await svc.add({ symbol: 'INFY' });

    assert.deepEqual(fetchedCalls, [['INFY.NS', '1d', '1mo']]);
    assert.deepEqual(barStore.calls.upsert, [['INFY', 2, 'yahoo']]);
    assert.equal(out.item.entryPrice, 210);
    assert.equal(out.item.prevClose, 200);
    assert.equal(out.item.entryChangePct, 5);
    assert.equal(out.item.entryDate, '2026-12-18');
    assert.equal(out.item.priceSource, 'bar');
    assert.equal(db.state.rows.length, 1);
  });

  test('falls back to cached Screener current price when no bars or live data exist', async () => {
    const fundamentals = {
      async getCachedMany(symbols) {
        const m = new Map();
        if (symbols.includes('TATACHEM')) m.set('TATACHEM', { symbol: 'TATACHEM', raw: {} });
        return m;
      },
      factsFromRow() {
        return {
          facts: { currentPrice: 1500.25 },
          fetchedAt: '2026-12-18T18:00:00.000Z',
          name: 'Tata Chemicals Limited',
          yahoo: { sector: 'Financial Services', industry: 'Banking' },
        };
      },
    };
    const barStore = fakeBarStore({});
    const market = { async _fetchYahooOHLCV() { return []; } };
    const { svc } = service({
      barStore,
      market,
      fundamentals,
      universeService: universeService([{ sym: 'TATACHEM', name: 'Tata Chemicals Limited' }]),
    });
    const out = await svc.add({ symbol: 'TATACHEM' });

    assert.equal(out.item.entryPrice, 1500.25);
    assert.equal(out.item.prevClose, null);
    assert.equal(out.item.entryChangePct, null);
    assert.equal(out.item.entryDate, '2026-12-18');
    assert.equal(out.item.priceSource, 'screener');
    assert.equal(out.item.sector, 'Banking');
  });

  test('upgrades a symbol-only universe name from cached fundamentals metadata', async () => {
    const bars = { TCS: [bar('2026-12-17', 100), bar('2026-12-18', 102)] };
    const fundamentals = {
      async getCachedMany(symbols) {
        const m = new Map();
        if (symbols.includes('TCS')) m.set('TCS', { symbol: 'TCS', raw: {} });
        return m;
      },
      factsFromRow() {
        return {
          facts: { currentPrice: 102 },
          fetchedAt: '2026-12-18T18:00:00.000Z',
          name: 'Tata Consultancy Services Limited',
          yahoo: { sector: 'Technology', industry: 'Information Technology Services' },
        };
      },
    };
    const { svc } = service({
      barStore: fakeBarStore(bars),
      fundamentals,
      universeService: universeService([{ sym: 'TCS', name: 'TCS', sector: 'IT' }]),
    });
    const out = await svc.add({ symbol: 'TCS' });
    assert.equal(out.item.name, 'Tata Consultancy Services Limited');
    assert.equal(out.item.sector, 'IT');
  });

  test('NO_PRICE when bars, live fetch and fundamentals are all empty', async () => {
    const barStore = fakeBarStore({});
    const market = { async _fetchYahooOHLCV() { return []; } };
    const { svc, db } = service({ barStore, market, universeService: universeService() });
    await assert.rejects(() => svc.add({ symbol: 'INFY' }), e => e.code === 'NO_PRICE');
    assert.equal(db.state.rows.length, 0);
  });

  test('BAD_SYMBOL for invalid tickers and ambiguous names', async () => {
    const barStore = fakeBarStore({});
    const { svc } = service({ barStore, universeService: universeService() });
    await assert.rejects(() => svc.add({ symbol: '$$$' }), e => e.code === 'BAD_SYMBOL');
    await assert.rejects(() => svc.add({ symbol: '   ' }), e => e.code === 'BAD_SYMBOL');
    await assert.rejects(() => svc.add({ symbol: 'not a real company' }), e => e.code === 'BAD_SYMBOL');
  });

  test('resolves a company name to its symbol and rejects ambiguous partial names', async () => {
    const bars = {
      TCS: [bar('2026-12-17', 100), bar('2026-12-18', 102)],
      INFY: [bar('2026-12-17', 150), bar('2026-12-18', 153)],
    };
    const { svc } = service({ barStore: fakeBarStore(bars), universeService: universeService() });
    const out = await svc.add({ symbol: 'infosys limited' });
    assert.equal(out.item.symbol, 'INFY');

    const twoTata = universeService([
      { sym: 'TATAMOTORS', name: 'Tata Motors Limited' },
      { sym: 'TATAMTRFIN', name: 'Tata Motors Finance Limited' },
    ]);
    const { svc: svc2 } = service({ barStore: fakeBarStore(bars), universeService: twoTata });
    await assert.rejects(() => svc2.add({ symbol: 'tata motors' }), e => e.code === 'BAD_SYMBOL');
  });

  test('returns already:true without inserting when an active observation exists', async () => {
    const bars = { TCS: [bar('2026-12-17', 100), bar('2026-12-18', 102)] };
    const barStore = fakeBarStore(bars);
    const { svc, db } = service({ barStore, universeService: universeService() });
    const first = await svc.add({ symbol: 'TCS' });
    const second = await svc.add({ symbol: 'TCS', note: 'again' });
    assert.equal(first.already, false);
    assert.equal(second.already, true);
    assert.equal(second.item.id, first.item.id);
    assert.equal(db.state.rows.length, 1);
    assert.equal(db.state.calls.filter(c => /^INSERT/.test(c.sql)).length, 1);
  });

  test('re-adding a symbol whose old row expired retires the old row and inserts a fresh one', async () => {
    const bars = { TCS: [bar('2026-12-17', 100), bar('2026-12-18', 102)] };
    const barStore = fakeBarStore(bars);
    const { svc, db } = service({ barStore, universeService: universeService() });
    db.state.rows.push(seedRow({
      id: 7,
      added_at: iso(NOW - 31 * DAY),
      entry_date: '2026-11-18',
      expires_at: iso(NOW - DAY),
    }));
    const out = await svc.add({ symbol: 'TCS' });
    assert.equal(out.already, false);
    assert.notEqual(out.item.id, 7);
    assert.equal(db.state.rows.length, 2);
    assert.equal(db.state.rows[0].removed_at, db.state.rows[0].expires_at);
    assert.equal(db.state.rows[1].removed_at, null);
  });
});

describe('ObservationService list', () => {
  function seeded() {
    const db = fakeDb();
    db.state.rows.push(
      seedRow({
        id: 1,
        symbol: 'TCS',
        source: 'qglp-core',
        source_label: 'QGLP Core',
        added_at: iso(NOW - 10 * DAY),
        entry_date: '2026-12-09',
        entry_price: 100,
        prev_close: 98,
        entry_change_pct: 2.04,
        expires_at: iso(NOW + 20 * DAY),
      }),
      seedRow({
        id: 2,
        symbol: 'INFY',
        name: 'Infosys Limited',
        sector: 'IT',
        source: 'manual',
        source_label: 'Manual add',
        added_at: iso(NOW - 25 * DAY),
        entry_date: '2026-11-24',
        entry_price: 100,
        prev_close: 101,
        entry_change_pct: -0.99,
        expires_at: iso(NOW + 5 * DAY),
      })
    );
    const bars = {
      TCS: [
        bar('2026-12-08', 98), bar('2026-12-09', 100), bar('2026-12-10', 104),
        bar('2026-12-16', 110), bar('2026-12-17', 108), bar('2026-12-18', 112),
      ],
      INFY: [
        bar('2026-11-20', 99), bar('2026-11-24', 100), bar('2026-11-28', 97),
        bar('2026-12-03', 99), bar('2026-12-09', 95), bar('2026-12-10', 92),
        bar('2026-12-18', 90),
      ],
      OTHER: [bar('2026-12-18', 50)],
    };
    const barStore = fakeBarStore(bars);
    return { db, barStore, ...service({ db, barStore, universeService: universeService() }) };
  }

  test('computes day change, total return, 1W and 15D milestones and phases', async () => {
    const { svc } = seeded();
    const out = await svc.list();
    assert.equal(out.items.length, 2);
    const tcs = out.items.find(i => i.symbol === 'TCS');
    const infy = out.items.find(i => i.symbol === 'INFY');

    assert.equal(tcs.daysTracked, 10);
    assert.equal(tcs.daysLeft, 20);
    assert.equal(tcs.phase, 'primary');
    assert.equal(tcs.currentPrice, 112);
    assert.equal(tcs.currentDate, '2026-12-18');
    assert.equal(tcs.dayChangePct, 3.7);
    assert.equal(tcs.totalReturnPct, 12);
    assert.equal(tcs.totalReturnAbs, 12);
    assert.equal(tcs.return1WPct, 10);
    assert.equal(tcs.return15DPct, null);
    assert.equal(tcs.maxReturnPct, 12);
    assert.equal(tcs.minReturnPct, 0);
    assert.equal(tcs.barsHeld, 4);
    assert.deepEqual(tcs.history.map(h => [h.date, h.close, h.pct]), [
      ['2026-12-09', 100, 0],
      ['2026-12-10', 104, 4],
      ['2026-12-16', 110, 10],
      ['2026-12-17', 108, 8],
      ['2026-12-18', 112, 12],
    ]);

    assert.equal(infy.daysTracked, 25);
    assert.equal(infy.daysLeft, 5);
    assert.equal(infy.phase, 'extended');
    assert.equal(infy.currentPrice, 90);
    assert.equal(infy.dayChangePct, -2.17);
    assert.equal(infy.totalReturnPct, -10);
    assert.equal(infy.totalReturnAbs, -10);
    assert.equal(infy.return1WPct, -3);
    assert.equal(infy.return15DPct, -5);
    assert.equal(infy.maxReturnPct, 0);
    assert.equal(infy.minReturnPct, -10);
    assert.deepEqual(infy.history.map(h => [h.date, h.close, h.pct]), [
      ['2026-11-24', 100, 0],
      ['2026-11-28', 97, -3],
      ['2026-12-03', 99, -1],
      ['2026-12-09', 95, -5],
      ['2026-12-10', 92, -8],
      ['2026-12-18', 90, -10],
    ]);
  });

  test('summarizes active observations overall and per source', async () => {
    const { svc } = seeded();
    const out = await svc.list();
    assert.deepEqual(out.summary, {
      active: 2,
      inPrimaryWindow: 1,
      inExtendedWindow: 1,
      withPrice: 2,
      avgTotalReturnPct: 1,
      medianTotalReturnPct: 1,
      winRatePct: 50,
      avgDayChangePct: 0.77,
    });
    const bySrc = Object.fromEntries(out.bySource.map(g => [g.source, g]));
    assert.deepEqual(bySrc['qglp-core'], {
      source: 'qglp-core', sourceLabel: 'QGLP Core', count: 1,
      withPrice: 1, avgTotalReturnPct: 12, winRatePct: 100,
    });
    assert.deepEqual(bySrc.manual, {
      source: 'manual', sourceLabel: 'Manual add', count: 1,
      withPrice: 1, avgTotalReturnPct: -10, winRatePct: 0,
    });
    assert.equal(out.trackingDays, 15);
    assert.equal(out.maxDays, 30);
    assert.equal(out.generatedAt, iso(NOW));
  });

  test('DATE columns returned as local-midnight Date objects keep their calendar date', () => {
    const { svc } = service({ universeService: universeService() });
    const row = seedRow({
      id: 3,
      symbol: 'TCS',
      added_at: new Date(2026, 11, 9),
      entry_date: new Date(2026, 11, 9),
      entry_price: 100,
      prev_close: 98,
      expires_at: new Date(2027, 0, 9),
    });
    const bars = new Map([['TCS', [
      bar('2026-12-09', 100), bar('2026-12-10', 104), bar('2026-12-16', 110), bar('2026-12-18', 112),
    ]]]);
    const item = svc._buildItem(row, bars, NOW);
    assert.equal(item.entryDate, '2026-12-09');
    assert.equal(item.addedAt, new Date(2026, 11, 9).toISOString());
    assert.equal(item.expiresAt, new Date(2027, 0, 9).toISOString());
    assert.equal(item.daysTracked, 10);
    assert.equal(item.return1WPct, 10);
    assert.deepEqual(item.history[0], { date: '2026-12-09', close: 100, pct: 0 });
    assert.equal(item.history[item.history.length - 1].date, '2026-12-18');
  });

  test('excludes removed and expired rows and handles missing bars', async () => {
    const db = fakeDb();
    db.state.rows.push(
      seedRow({ id: 1, symbol: 'TCS', entry_date: '2026-12-17', expires_at: iso(NOW + DAY) }),
      seedRow({ id: 2, symbol: 'INFY', expires_at: iso(NOW - DAY) }),
      seedRow({ id: 3, symbol: 'HDFCBANK', expires_at: iso(NOW + DAY), removed_at: iso(NOW - 2 * DAY) }),
      seedRow({
        id: 4, symbol: 'TATAMOTORS', name: 'Tata Motors Limited', added_at: iso(NOW - 2 * DAY),
        entry_date: '2026-12-17', entry_price: 500, prev_close: 490, expires_at: iso(NOW + 28 * DAY),
      })
    );
    const barStore = fakeBarStore({ TCS: [bar('2026-12-18', 110)] });
    const { svc } = service({ db, barStore, universeService: universeService() });
    const out = await svc.list();
    assert.deepEqual(out.items.map(i => i.symbol), ['TCS', 'TATAMOTORS']);
    const tcs = out.items.find(i => i.symbol === 'TCS');
    assert.equal(tcs.currentPrice, 110);
    assert.equal(tcs.dayChangePct, null);
    assert.equal(tcs.totalReturnPct, 10);
    assert.equal(tcs.maxReturnPct, 10);
    assert.equal(tcs.return1WPct, null);
    assert.equal(tcs.return15DPct, null);
    const tm = out.items.find(i => i.symbol === 'TATAMOTORS');
    assert.equal(tm.currentPrice, null);
    assert.equal(tm.dayChangePct, null);
    assert.equal(tm.totalReturnPct, null);
    assert.equal(tm.maxReturnPct, 0);
    assert.equal(tm.minReturnPct, 0);
    assert.equal(tm.phase, 'primary');
    assert.equal(tm.daysLeft, 28);
  });

  test('refresh fetches live bars for active symbols and reports stats', async () => {
    const db = fakeDb();
    db.state.rows.push(
      seedRow({ id: 1, symbol: 'TCS', expires_at: iso(NOW + DAY) }),
      seedRow({ id: 2, symbol: 'INFY', expires_at: iso(NOW + DAY) }),
      seedRow({ id: 3, symbol: 'OLD', expires_at: iso(NOW - DAY) })
    );
    const barStore = fakeBarStore({});
    const calls = [];
    const market = {
      async _fetchYahooOHLCV(sym) {
        calls.push(sym);
        if (sym === 'TCS.NS') return [bar('2026-12-18', 120)];
        return [];
      },
    };
    const { svc } = service({ db, barStore, market, universeService: universeService() });
    const out = await svc.list({ refresh: true });
    assert.deepEqual(calls.sort(), ['INFY.NS', 'TCS.NS']);
    assert.deepEqual(out.refresh, { attempted: 2, refreshed: 1, failed: 1 });
    assert.deepEqual(barStore.calls.upsert, [['TCS', 1, 'yahoo']]);
  });
});

describe('ObservationService remove and search', () => {
  test('soft-removes an observation and returns null when already gone or invalid', async () => {
    const db = fakeDb();
    db.state.rows.push(seedRow({ id: 5, symbol: 'TCS', expires_at: iso(NOW + DAY) }));
    const { svc } = service({ db, universeService: universeService() });
    const removed = await svc.remove('5');
    assert.deepEqual(removed, { id: 5, symbol: 'TCS' });
    assert.equal(db.state.rows[0].removed_at, iso(NOW));
    assert.equal(await svc.remove(5), null);
    await assert.rejects(() => svc.remove('abc'), e => e.code === 'BAD_ID');
    await assert.rejects(() => svc.remove(0), e => e.code === 'BAD_ID');
  });

  test('searchSymbols ranks exact, prefix then substring matches', async () => {
    const { svc } = service({
      universeService: universeService([
        { sym: 'TATACHEM', name: 'Tata Chemicals Limited' },
        { sym: 'TCS', name: 'Tata Consultancy Services Limited' },
        { sym: 'TATAMOTORS', name: 'Tata Motors Limited' },
        { sym: 'INFY', name: 'Infosys Limited' },
        { sym: 'TCSNS', name: 'Tata Teleservices Limited' },
      ]),
    });
    assert.deepEqual((await svc.searchSymbols('tcs')).map(i => i.symbol), ['TCS', 'TCSNS']);
    assert.deepEqual((await svc.searchSymbols('tatam')).map(i => i.symbol), ['TATAMOTORS']);
    assert.deepEqual((await svc.searchSymbols('consultancy')).map(i => i.symbol), ['TCS']);
    assert.deepEqual((await svc.searchSymbols('infy'))[0], { symbol: 'INFY', name: 'Infosys Limited' });
    assert.deepEqual(await svc.searchSymbols(''), []);
    assert.deepEqual(await svc.searchSymbols('zzzz'), []);
    assert.equal((await svc.searchSymbols('tata', 2)).length, 2);
  });

  test('service without a database rejects capture paths with NO_DB', async () => {
    const { svc } = service({ db: null, universeService: universeService() });
    await assert.rejects(() => svc.add({ symbol: 'TCS' }), e => e.code === 'NO_DB');
    await assert.rejects(() => svc.list(), e => e.code === 'NO_DB');
    await assert.rejects(() => svc.remove(1), e => e.code === 'NO_DB');
  });
});
