'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const UniverseService = require('../src/services/universeService');
const { UNIVERSE } = require('../src/services/universe');
const { parseCsv } = require('../src/holdings/csvParser');

describe('UniverseService', () => {
  const NOW = 1704067200000; // 2024-01-01 00:00:00 UTC
  const fakeDb = (queryFn) => {
    const calls = [];
    return {
      query: async (text, params) => {
        calls.push({ text, params });
        if (queryFn) return await queryFn(text, params);
        return { rows: [] };
      },
      calls,
    };
  };
  const fakeNseData = {
    fetchStaticText: async (url) => {
      if (url.includes('EQUITY_L.csv')) {
        return 'SYMBOL,NAME OF COMPANY,SERIES,ISIN NUMBER,DATE OF LISTING,PAID UP VALUE,MARKET LOT,FACE VALUE\n' +
               'RELIANCE,Reliance Industries Ltd,EQ,INE002A01018,1997-07-15,10,1,10\n' +
               'TCS,Tata Consultancy Services Ltd,EQ,INE00A01021,2000-08-24,2,5,1\n' +
               'HDFCBANK,HDFC Bank Ltd,EQ,INE002A01027,1995-08-26,10,1,2';
      }
      throw new Error('URL not found');
    },
    getBhavCopy: async () => {
      return {
        ok: true,
        data: [
          { sym: 'RELIANCE', name: 'Reliance Industries Ltd' },
          { sym: 'TCS', name: 'Tata Consultancy Services Ltd' },
          { sym: 'HDFCBANK', name: 'HDFC Bank Ltd' },
        ],
      };
    },
  };

  describe('parseEquityListCsv', () => {
    test('parses NSE equity list CSV', () => {
      const csv = 'SYMBOL,NAME OF COMPANY,SERIES,ISIN NUMBER,DATE OF LISTING,PAID UP VALUE,MARKET LOT,FACE VALUE\n' +
                  'RELIANCE,Reliance Industries Ltd,EQ,INE002A01018,1997-07-15,10,1,10\n' +
                  'TCS,Tata Consultancy Services Ltd,EQ,INE00A01021,2000-08-24,2,5,1\n' +
                  'HDFCBANK,HDFC Bank Ltd,EQ,INE002A01027,1995-08-26,10,1,2';
      const rows = UniverseService.parseEquityListCsv(csv);
      assert.equal(rows.length, 3);
      assert.deepEqual(rows[0], {
        symbol: 'RELIANCE',
        name: 'Reliance Industries Ltd',
        series: 'EQ',
        isin: 'INE002A01018',
        listing_date: '1997-07-15',
        paid_up_value: 10,
        market_lot: 1,
        face_value: 10,
      });
    });

    test('handles BOM and extra spaces', () => {
      const csv = '\ufeffSYMBOL,NAME OF COMPANY\n' +
                  '  RELIANCE  ,  Reliance Industries Ltd  \n' +
                  'TCS,Tata Consultancy Services Ltd';
      const rows = UniverseService.parseEquityListCsv(csv);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].symbol, 'RELIANCE');
      assert.equal(rows[0].name, 'Reliance Industries Ltd');
    });

    test('filters invalid symbols', () => {
      const csv = 'SYMBOL,NAME\n' +
                  'RELIANCE,Reliance\n' +
                  'INVALID SYMBOL,Invalid\n' +
                  'TCS,Tata\n';
      const rows = UniverseService.parseEquityListCsv(csv);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].symbol, 'RELIANCE');
      assert.equal(rows[1].symbol, 'TCS');
    });

    test('throws on empty CSV', () => {
      assert.throws(() => UniverseService.parseEquityListCsv(''), /NSE equity list is empty/);
    });

    test('throws on missing header', () => {
      const csv = 'NOTSYM,NOT NAME\nRELIANCE,Reliance';
      assert.throws(() => UniverseService.parseEquityListCsv(csv), /NSE equity list header not found/);
    });
  });

  describe('cleanBase', () => {
    test('normalizes symbols', () => {
      assert.equal(UniverseService.cleanBase('RELIANCE.NS'), 'RELIANCE');
      assert.equal(UniverseService.cleanBase('reliance.ns'), 'RELIANCE');
      assert.equal(UniverseService.cleanBase('  RELIANCE.NS  '), 'RELIANCE');
      assert.equal(UniverseService.cleanBase('TCS'), 'TCS');
      assert.equal(UniverseService.cleanBase(''), '');
      assert.equal(UniverseService.cleanBase(null), '');
    });
  });

  describe('service lifecycle', () => {
    test('constructs with options', () => {
      const service = new UniverseService(fakeDb(), {
        nseData: fakeNseData,
        now: () => NOW,
        cacheTtlMs: 3600000,
      });
      assert.ok(service.db);
      assert.ok(service.nseData);
      assert.equal(service.now(), NOW);
      assert.equal(service.cacheTtlMs, 3600000);
    });

    test('fallback to static on init without db', async () => {
      const service = new UniverseService(null, {
        now: () => NOW,
        // Hermetic: never hit the real NSE from unit tests.
        fetchText: async () => { throw new Error('offline'); },
      });
      await service.init();
      const payload = await service.getUniverse();
      assert.equal(payload.source, 'static-universe');
      assert.equal(payload.total, UNIVERSE.length);
    });

    test('starts scheduler', () => {
      const service = new UniverseService(fakeDb(), {
        now: () => NOW,
      });
      service.startScheduler();
      assert.ok(service._timer);
      if (service._timer) clearInterval(service._timer);
    });
  });

  describe('universe refresh', () => {
    test('fetches from NSE CSV', async () => {
      const expected = [
        { symbol: 'RELIANCE', name: 'Reliance Industries Ltd', series: 'EQ', isin: 'INE002A01018', listing_date: '1997-07-15', paid_up_value: 10, market_lot: 1, face_value: 10, source: 'nse-equity-list' },
        { symbol: 'TCS', name: 'Tata Consultancy Services Ltd', series: 'EQ', isin: 'INE00A01021', listing_date: '2000-08-24', paid_up_value: 2, market_lot: 5, face_value: 1, source: 'nse-equity-list' },
        { symbol: 'HDFCBANK', name: 'HDFC Bank Ltd', series: 'EQ', isin: 'INE002A01027', listing_date: '1995-08-26', paid_up_value: 10, market_lot: 1, face_value: 2, source: 'nse-equity-list' }];
      
      const db = fakeDb(async (text, params) => {
        if (text.includes('INSERT INTO nse_universe')) {
          return { rows: [{ symbol: 'RELIANCE' }] };
        }
        return { rows: [] };
      });
      
      const service = new UniverseService(db, {
        nseData: fakeNseData,
        now: () => NOW,
      });
      
      const payload = await service.refresh();
      assert.equal(payload.total, 3);
      assert.equal(payload.source, 'nse-equity-list');
      assert.equal(payload.entries[0].symbol, 'RELIANCE');
      assert.equal(payload.entries[0].sym, 'RELIANCE.NS');
      // Curated static metadata name wins over the raw CSV name.
      assert.equal(payload.entries[0].name, 'Reliance Industries');
      assert.equal(service.lastRefresh.ok, true);
      assert.equal(service.lastRefresh.total, 3);
    });

    test('falls back to bhavcopy on CSV failure', async () => {
      const failingNseData = {
        fetchStaticText: async () => { throw new Error('Network error'); },
        getBhavCopy: async () => {
          return {
            ok: true,
            data: [
              { sym: 'RELIANCE', name: 'Reliance Industries Ltd' },
              { sym: 'TCS', name: 'Tata Consultancy Services Ltd' },
            ],
          };
        },
      };
      
      const db = fakeDb();
      const service = new UniverseService(db, {
        nseData: failingNseData,
        now: () => NOW,
      });
      
      const payload = await service.refresh();
      assert.equal(payload.total, 2);
      assert.equal(payload.source, 'nse-bhavcopy');
      assert.equal(payload.entries[0].symbol, 'RELIANCE');
      assert.equal(payload.entries[0].name, 'Reliance Industries');
    });

    test('reports refresh failure and falls back to static on all failures', async () => {
      const failingNseData = {
        fetchStaticText: async () => { throw new Error('Network error'); },
        getBhavCopy: async () => { throw new Error('Bhav copy error'); },
      };
      
      const db = fakeDb();
      const service = new UniverseService(db, {
        nseData: failingNseData,
        now: () => NOW,
      });
      
      await assert.rejects(() => service.refresh(), /NSE equity list unavailable/);
      assert.equal(service.lastRefresh.ok, false);

      const payload = await service.getUniverse({ refresh: true, allowFailure: true });
      assert.equal(payload.total, UNIVERSE.length);
      assert.equal(payload.source, 'static-universe');
    });
  });

  describe('database persistence', () => {
    test('persists to database', async () => {
      const db = fakeDb();
      const service = new UniverseService(db, {
        nseData: fakeNseData,
        now: () => NOW,
      });
      
      await service.refresh();
      
      // One batched upsert, then the deactivation UPDATE for missing symbols.
      assert.equal(db.calls.length, 2);
      const insertCall = db.calls[0];
      assert.ok(insertCall.text.includes('INSERT INTO nse_universe'));
      assert.ok(insertCall.params.length > 0);
    });

    test('deactivates missing symbols', async () => {
      const db = fakeDb(async (text, params) => {
        if (text.includes('UPDATE nse_universe SET active = FALSE')) {
          return { rows: [] };
        }
        return { rows: [] };
      });
      
      const service = new UniverseService(db, {
        nseData: fakeNseData,
        now: () => NOW,
      });
      
      await service.refresh();
      
      assert.equal(db.calls.length, 2);
      const updateCall = db.calls[1];
      assert.ok(updateCall.text.includes('UPDATE nse_universe SET active = FALSE'));
      assert.deepEqual(updateCall.params, [['RELIANCE', 'TCS', 'HDFCBANK']]);
    });
  });

  describe('caching', () => {
    test('serves from cache when fresh', async () => {
      const db = fakeDb(async () => ({
        rows: [
          { symbol: 'RELIANCE', name: 'Reliance', source: 'test', fetched_at: new Date(NOW - 3600000).toISOString() }
        ]
      }));
      
      const service = new UniverseService(db, {
        now: () => NOW,
        cacheTtlMs: 7200000, // 2 hours
      });
      
      // First call loads from DB
      const payload1 = await service.getUniverse();
      assert.equal(payload1.source, 'test');
      
      // Second call uses cache
      const payload2 = await service.getUniverse();
      assert.equal(payload2.source, 'test');
      
      assert.equal(db.calls.length, 1);
    });

    test('refreshes stale cache', async () => {
      const db = fakeDb(async () => ({
        rows: [
          { symbol: 'RELIANCE', name: 'Reliance', source: 'test', fetched_at: new Date(NOW - 3600000).toISOString() }
        ]
      }));
      
      const service = new UniverseService(db, {
        nseData: fakeNseData,
        now: () => NOW,
        cacheTtlMs: 1800000, // 30 minutes
      });
      
      // First call loads from DB and kicks off a background refresh (stale).
      const payload1 = await service.getUniverse();
      assert.equal(payload1.source, 'test');

      // Let the background refresh finish, then the cache serves the fresh list.
      if (service._refreshing) await service._refreshing;
      const payload2 = await service.getUniverse();
      assert.equal(payload2.source, 'nse-equity-list');

      // 1 DB load + 1 batched upsert + 1 deactivation UPDATE.
      assert.equal(db.calls.length, 3);
    });

    test('handles database errors gracefully', async () => {
      const db = fakeDb(async () => { throw new Error('DB error'); });
      
      const service = new UniverseService(db, {
        nseData: fakeNseData,
        now: () => NOW,
      });
      
      // DB failure falls through to a live NSE fetch instead of failing.
      const payload = await service.getUniverse();
      assert.equal(payload.source, 'nse-equity-list');
      assert.equal(payload.total, 3);
    });
  });

  describe('background refresh', () => {
    test('triggers background refresh on stale cache', async () => {
      let refreshCalled = false;
      const db = fakeDb(async () => ({
        rows: [
          { symbol: 'RELIANCE', name: 'Reliance', source: 'test', fetched_at: new Date(NOW - 3600000).toISOString() }
        ]
      }));
      
      const service = new UniverseService(db, {
        nseData: fakeNseData,
        now: () => NOW,
        cacheTtlMs: 1800000, // 30 minutes
      });
      
      // Mock refresh to track calls
      const originalRefresh = service.refresh;
      service.refresh = async () => {
        refreshCalled = true;
        return await originalRefresh();
      };
      
      // Get universe - should trigger background refresh
      await service.getUniverse();
      
      // Background refresh should be called
      assert.ok(refreshCalled);
    });
  });

  describe('status reporting', () => {
    test('reports status with cache', async () => {
      const db = fakeDb(async () => ({
        rows: [
          { symbol: 'RELIANCE', name: 'Reliance', source: 'test', fetched_at: new Date(NOW).toISOString() }
        ]
      }));
      
      const service = new UniverseService(db, {
        now: () => NOW,
      });
      
      await service.getUniverse();
      
      const status = service.status();
      assert.equal(status.total, 1);
      assert.equal(status.source, 'test');
      assert.ok(status.refreshedAt);
      assert.equal(status.isRefreshing, false);
    });

    test('reports status without cache', async () => {
      const service = new UniverseService(null, {
        now: () => NOW,
      });
      
      const status = service.status();
      assert.equal(status.total, 0);
      assert.equal(status.source, null);
      assert.equal(status.refreshedAt, null);
      assert.equal(status.isRefreshing, false);
    });
  });
});