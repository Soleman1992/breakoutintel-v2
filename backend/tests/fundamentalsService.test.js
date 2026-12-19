'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const FundamentalsService = require('../src/services/fundamentalsService');

const TCS_HTML = fs.readFileSync(path.join(__dirname, 'fixtures', 'screener-TCS.html'), 'utf8');
const NOW = Date.parse('2026-12-16T00:00:00Z');
const THROTTLE_DEFAULT = 4500;

function httpError(status, headers = {}) {
  const err = new Error(`Request failed with status code ${status}`);
  err.response = { status, headers };
  return err;
}

function summaryResponse(currentRatio, enterpriseValue) {
  return {
    status: 200,
    data: {
      quoteSummary: {
        result: [{
          financialData: currentRatio == null ? {} : { currentRatio: { raw: currentRatio } },
          defaultKeyStatistics: enterpriseValue == null ? {} : { enterpriseValue: { raw: enterpriseValue } },
        }],
      },
    },
  };
}

function sequentialHttp(responses) {
  const requests = [];
  const queue = [...responses];
  return {
    requests,
    http: {
      async get(url, opts) {
        requests.push({ url, opts });
        if (!queue.length) throw new Error('unexpected HTTP request');
        const next = queue.shift();
        if (next instanceof Error) throw next;
        if (typeof next === 'function') return next(url, opts);
        return next;
      },
    },
  };
}

function fakeDb(handler) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      return handler(sql, params);
    },
  };
}

describe('FundamentalsService Screener fetching', () => {
  test('builds consolidated and standalone URLs with configured headers/timeout', async () => {
    const requests = [];
    const http = {
      async get(url, opts) {
        requests.push({ url, opts });
        return { data: `<html data-url="${url}"></html>` };
      },
    };
    const svc = new FundamentalsService(null, { http, timeoutMs: 12345, headers: { 'X-Test': 'yes' } });
    const html = await svc.fetchScreenerHtml('tcs.ns', 'consolidated');
    assert.equal(html, '<html data-url="https://www.screener.in/company/TCS/consolidated/"></html>');
    await svc.fetchScreenerHtml('INFY', 'standalone');
    assert.equal(requests[1].url, 'https://www.screener.in/company/INFY/');
    assert.equal(requests[0].opts.timeout, 12345);
    assert.deepEqual(requests[0].opts.headers, { 'X-Test': 'yes' });
    assert.equal(requests[0].opts.responseType, 'text');
  });

  test('maps Screener failures to structured codes and preserves Retry-After', async () => {
    const svcWith = err => {
      const http = { async get() { throw err; } };
      return new FundamentalsService(null, { http });
    };

    await assert.rejects(
      () => svcWith(httpError(429, { 'retry-after': '120' })).fetchScreenerHtml('TCS'),
      e => e.code === 'RATE_LIMITED' && e.status === 429 && e.retryAfterMs === 120000
    );
    await assert.rejects(
      () => svcWith(httpError(404)).fetchScreenerHtml('TCS'),
      e => e.code === 'NOT_FOUND' && e.status === 404
    );
    await assert.rejects(
      () => svcWith({ message: 'timeout of 20000ms exceeded', code: 'ECONNABORTED' }).fetchScreenerHtml('TCS'),
      e => e.code === 'TIMEOUT'
    );
    await assert.rejects(
      () => svcWith({ message: 'getaddrinfo ENOTFOUND www.screener.in' }).fetchScreenerHtml('TCS'),
      e => e.code === 'SCREENER_FETCH_FAILED' && /ENOTFOUND/.test(e.message)
    );
    await assert.rejects(
      () => svcWith({ message: 'Request failed with status code 500', response: { status: 500, headers: {} } }).fetchScreenerHtml('TCS'),
      e => e.code === 'SCREENER_FETCH_FAILED' && /HTTP 500/.test(e.message)
    );
    await assert.rejects(
      () => svcWith(new Error('never called')).fetchScreenerHtml('   '),
      e => e.code === 'INVALID_SYMBOL'
    );
  });

  test('uses the consolidated page when valid and reports its source URL', async () => {
    const { http, requests } = sequentialHttp([{ data: TCS_HTML }]);
    const svc = new FundamentalsService(null, { http });
    const snap = await svc.fetchScreenerSnapshot('tcs.ns');
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/company\/TCS\/consolidated\/$/);
    assert.equal(snap.fetchMode, 'consolidated');
    assert.equal(snap.source, 'screener.in');
    assert.equal(snap.sourceUrl, 'https://www.screener.in/company/TCS/consolidated/');
    assert.equal(snap.symbol, 'TCS');
    assert.equal(snap.name, 'Tata Consultancy Services Ltd');
  });

  test('falls back to standalone only after a consolidated fetch or parse failure', async () => {
    const fetchFail = sequentialHttp([
      Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, headers: {} } }),
      { data: TCS_HTML },
    ]);
    const svcA = new FundamentalsService(null, { http: fetchFail.http });
    const a = await svcA.fetchScreenerSnapshot('TCS');
    assert.equal(fetchFail.requests.length, 2);
    assert.match(fetchFail.requests[0].url, /\/consolidated\/$/);
    assert.equal(fetchFail.requests[1].url, 'https://www.screener.in/company/TCS/');
    assert.equal(a.fetchMode, 'standalone');
    assert.equal(a.sourceUrl, 'https://www.screener.in/company/TCS/');
    assert.equal(a.name, 'Tata Consultancy Services Ltd');

    const parseFail = sequentialHttp([
      { data: '<html><body>not a company page</body></html>' },
      { data: TCS_HTML },
    ]);
    const svcB = new FundamentalsService(null, { http: parseFail.http });
    const b = await svcB.fetchScreenerSnapshot('TCS');
    assert.equal(parseFail.requests.length, 2);
    assert.equal(b.fetchMode, 'standalone');
    assert.equal(b.name, 'Tata Consultancy Services Ltd');
  });

  test('does not retry standalone after a consolidated rate limit and surfaces final errors', async () => {
    const limited = sequentialHttp([
      Object.assign(httpError(429, { 'retry-after': '90' }), { message: 'Screener rate limit' }),
    ]);
    const svc = new FundamentalsService(null, { http: limited.http });
    await assert.rejects(
      () => svc.fetchScreenerSnapshot('TCS'),
      e => e.code === 'RATE_LIMITED' && e.retryAfterMs === 90000
    );
    assert.equal(limited.requests.length, 1);

    const bothFail = sequentialHttp([httpError(404), httpError(500)]);
    const svc2 = new FundamentalsService(null, { http: bothFail.http });
    await assert.rejects(() => svc2.fetchScreenerSnapshot('TCS'), e => e.status === 404 && e.code === 'NOT_FOUND');
    assert.equal(bothFail.requests.length, 2);

    const invalid = sequentialHttp([]);
    const svc3 = new FundamentalsService(null, { http: invalid.http });
    await assert.rejects(() => svc3.fetchScreenerSnapshot('  '), e => e.code === 'INVALID_SYMBOL');
    assert.equal(invalid.requests.length, 0);
  });
});

describe('FundamentalsService Yahoo enrichment', () => {
  test('obtains cookie+crumb, parses enrichment, caches the session and refreshes it after TTL', async () => {
    let now = NOW;
    const seed = { status: 200, headers: { 'set-cookie': ['A=1; Path=/; HttpOnly', 'B=2; Path=/'] }, data: '' };
    const seed2 = { status: 200, headers: { 'set-cookie': 'C=3; Path=/' }, data: '' };
    const { http, requests } = sequentialHttp([
      seed,
      { status: 200, data: 'crumb-1' },
      summaryResponse(1.8, 5e11),
      summaryResponse(2.1, 6e11),
      seed2,
      { status: 200, data: 'crumb-2' },
      summaryResponse(2.4, 7e11),
    ]);
    const svc = new FundamentalsService(null, { http, now: () => now, yahooSessionTtlMs: 3600000 });

    const first = await svc.fetchYahooEnrichment('tcs.ns');
    assert.equal(first.currentRatio, 1.8);
    assert.equal(first.enterpriseValueCr, 50000);
    assert.equal(first.fetchedAt, new Date(NOW).toISOString());
    assert.equal('error' in first, false);
    assert.equal(requests.length, 3);
    assert.equal(requests[0].url, 'https://fc.yahoo.com');
    assert.equal(requests[1].url, 'https://query1.finance.yahoo.com/v1/test/getcrumb');
    assert.equal(requests[1].opts.headers.Cookie, 'A=1; B=2');
    assert.equal(requests[2].url, 'https://query1.finance.yahoo.com/v10/finance/quoteSummary/TCS.NS?modules=financialData%2CdefaultKeyStatistics%2CassetProfile&crumb=crumb-1');
    assert.equal(requests[2].opts.headers.Cookie, 'A=1; B=2');

    const second = await svc.fetchYahooEnrichment('TCS');
    assert.equal(second.currentRatio, 2.1);
    assert.equal(second.enterpriseValueCr, 60000);
    assert.equal(requests.length, 4);
    assert.match(requests[3].url, /quoteSummary\/TCS\.NS\?/);

    now += 3600001;
    const third = await svc.fetchYahooEnrichment('TCS');
    assert.equal(third.currentRatio, 2.4);
    assert.equal(third.enterpriseValueCr, 70000);
    assert.equal(requests.length, 7);
    assert.equal(requests[4].url, 'https://fc.yahoo.com');
    assert.equal(requests[5].url, 'https://query1.finance.yahoo.com/v1/test/getcrumb');
    assert.match(requests[6].url, /crumb=crumb-2$/);
    assert.equal(requests[6].opts.headers.Cookie, 'C=3');
  });

  test('renews the session once after Yahoo 401 before giving up', async () => {
    const seed = { status: 200, headers: { 'set-cookie': ['A=1; Path=/'] }, data: '' };
    const { http, requests } = sequentialHttp([
      seed,
      { status: 200, data: 'crumb-1' },
      { status: 401, data: {} },
      seed,
      { status: 200, data: 'crumb-2' },
      summaryResponse(1.5, 1e11),
    ]);
    const svc = new FundamentalsService(null, { http, now: () => NOW });
    const out = await svc.fetchYahooEnrichment('TCS');
    assert.equal(out.currentRatio, 1.5);
    assert.equal(out.enterpriseValueCr, 10000);
    assert.equal(requests.length, 6);
    assert.equal(requests[0].url, 'https://fc.yahoo.com');
    assert.equal(requests[3].url, 'https://fc.yahoo.com');
    assert.match(requests[5].url, /crumb=crumb-2$/);
  });

  test('contains Yahoo failures and returns null enrichment with an error code', async () => {
    const noCookie = sequentialHttp([{ status: 200, headers: {}, data: '' }]);
    const svcA = new FundamentalsService(null, { http: noCookie.http, now: () => NOW });
    const a = await svcA.fetchYahooEnrichment('TCS');
    assert.deepEqual(a, {
      currentRatio: null, enterpriseValueCr: null, fetchedAt: new Date(NOW).toISOString(), error: 'YAHOO_SESSION_FAILED',
    });
    assert.equal(noCookie.requests.length, 1);

    const seed = { status: 200, headers: { 'set-cookie': ['A=1; Path=/'] }, data: '' };
    const rateLimited = sequentialHttp([seed, { status: 200, data: 'crumb' }, { status: 429, data: {} }]);
    const svcB = new FundamentalsService(null, { http: rateLimited.http, now: () => NOW });
    const b = await svcB.fetchYahooEnrichment('TCS');
    assert.equal(b.currentRatio, null);
    assert.equal(b.enterpriseValueCr, null);
    assert.equal(b.error, 'YAHOO_RATE_LIMITED');
    assert.equal(rateLimited.requests.length, 3);

    const empty = sequentialHttp([
      seed,
      { status: 200, data: 'crumb' },
      { status: 200, data: { quoteSummary: { result: [] } } },
      seed,
      { status: 200, data: 'crumb' },
      { status: 200, data: { quoteSummary: { result: [] } } },
    ]);
    const svcC = new FundamentalsService(null, { http: empty.http, now: () => NOW });
    const c = await svcC.fetchYahooEnrichment('TCS');
    assert.equal(c.error, 'YAHOO_EMPTY');
    assert.equal(c.currentRatio, null);
    assert.equal(empty.requests.length, 6);
  });
});

describe('FundamentalsService PostgreSQL cache', () => {
  test('getCached normalizes symbols and parses JSON data; bad rows fail soft', async () => {
    const row = { symbol: 'TCS', data: '{"name":"TCS"}', source: 'screener.in', fetched_at: '2026-12-10T00:00:00.000Z' };
    let handler = async () => ({ rows: [row] });
    const db = fakeDb((sql, params) => handler(sql, params));
    const svc = new FundamentalsService(db, { now: () => NOW });

    const got = await svc.getCached('tcs.ns');
    assert.deepEqual(got, {
      symbol: 'TCS',
      data: { name: 'TCS' },
      source: 'screener.in',
      fetchedAt: '2026-12-10T00:00:00.000Z',
      fetchedAtMs: Date.parse('2026-12-10T00:00:00.000Z'),
    });
    assert.deepEqual(db.calls[0].params, ['TCS']);

    handler = async () => ({ rows: [{ ...row, data: '{bad json' }] });
    assert.equal(await svc.getCached('TCS'), null);
    handler = async () => ({ rows: [{ ...row, data: null }] });
    assert.equal(await svc.getCached('TCS'), null);
    handler = async () => ({ rows: [] });
    assert.equal(await svc.getCached('TCS'), null);
    handler = async () => { throw new Error('db down'); };
    assert.equal(await svc.getCached('TCS'), null);
    assert.equal(await new FundamentalsService(null).getCached('TCS'), null);
  });

  test('getCachedMany dedupes symbols, decodes rows and skips malformed JSON', async () => {
    const db = fakeDb(async () => ({
      rows: [
        { symbol: 'TCS', data: '{"name":"TCS"}', source: 'screener.in', fetched_at: '2026-12-10T00:00:00Z' },
        { symbol: 'BAD', data: '{oops', source: 'screener.in', fetched_at: '2026-12-10T00:00:00Z' },
        { symbol: 'RAW', data: { name: 'Raw' }, source: null, fetched_at: '2026-12-11T00:00:00Z' },
        { symbol: 'NODATA', data: null, source: 'screener.in', fetched_at: '2026-12-11T00:00:00Z' },
      ],
    }));
    const svc = new FundamentalsService(db, { now: () => NOW });
    const map = await svc.getCachedMany(['tcs.ns', 'TCS', 'infy', 'bad', 'raw']);
    assert.deepEqual(db.calls[0].params, [['TCS', 'INFY', 'BAD', 'RAW']]);
    assert.deepEqual([...map.keys()], ['TCS', 'RAW']);
    assert.equal(map.get('TCS').data.name, 'TCS');
    assert.equal(map.get('TCS').source, 'screener.in');
    assert.equal(map.get('RAW').data.name, 'Raw');
    assert.equal(map.get('RAW').source, 'screener.in');
    assert.equal(await new FundamentalsService(null).getCachedMany(['TCS']) instanceof Map, true);
  });

  test('getCachedMany swallows query errors and returns an empty Map', async () => {
    const consoleWarn = console.warn;
    console.warn = () => {};
    try {
      const svc = new FundamentalsService(fakeDb(async () => { throw new Error('db down'); }), { now: () => NOW });
      const map = await svc.getCachedMany(['TCS']);
      assert.equal(map.size, 0);
    } finally {
      console.warn = consoleWarn;
    }
  });

  test('saveSnapshot upserts JSON with fetchedAt and defaults source', async () => {
    const db = fakeDb(async () => ({ rows: [] }));
    const svc = new FundamentalsService(db, { now: () => NOW });
    const ok = await svc.saveSnapshot('tcs.ns', {
      name: 'TCS', source: 'custom', fetchedAt: '2026-12-15T12:00:00.000Z',
    });
    assert.equal(ok, true);
    const [call] = db.calls;
    assert.match(call.sql, /INSERT INTO stock_fundamentals/);
    assert.match(call.sql, /ON CONFLICT \(symbol\) DO UPDATE/);
    assert.equal(call.params[0], 'TCS');
    assert.deepEqual(JSON.parse(call.params[1]), { name: 'TCS', source: 'custom', fetchedAt: '2026-12-15T12:00:00.000Z' });
    assert.equal(call.params[2], 'custom');
    assert.equal(call.params[3], '2026-12-15T12:00:00.000Z');

    assert.equal(await new FundamentalsService(null).saveSnapshot('TCS', { name: 'TCS' }), false);
    assert.equal(await svc.saveSnapshot('', { name: 'TCS' }), false);
    assert.equal(await svc.saveSnapshot('TCS', null), false);
  });

  test('saveSnapshot returns false instead of throwing when the query fails', async () => {
    const consoleWarn = console.warn;
    console.warn = () => {};
    try {
      const svc = new FundamentalsService(fakeDb(async () => { throw new Error('db down'); }), { now: () => NOW });
      assert.equal(await svc.saveSnapshot('TCS', { name: 'TCS' }), false);
    } finally {
      console.warn = consoleWarn;
    }
  });

  test('factsFromRow derives age/staleness and rejects unusable rows', () => {
    const svc = new FundamentalsService(null, { now: () => NOW, ttlHours: 1 });
    const fresh = svc.factsFromRow({
      data: { name: 'Test Co' },
      source: 'screener.in',
      fetchedAt: '2026-12-15T23:00:00.000Z',
      fetchedAtMs: NOW - 3600000,
    });
    assert.equal(fresh.ageHours, 1);
    assert.equal(fresh.ageMs, 3600000);
    assert.equal(fresh.stale, false);
    assert.equal(fresh.source, 'screener.in');
    assert.equal(fresh.name, 'Test Co');
    assert.equal(typeof fresh.facts, 'object');

    const stale = svc.factsFromRow({
      data: { name: 'Old Co' }, fetchedAt: '2026-12-15T22:00:00.000Z', fetchedAtMs: NOW - 2 * 3600000, source: null,
    });
    assert.equal(stale.stale, true);
    assert.equal(stale.ageHours, 2);
    assert.equal(stale.source, 'screener.in');

    const unknownAge = svc.factsFromRow({ data: { name: 'No Time' } });
    assert.equal(unknownAge.ageMs, null);
    assert.equal(unknownAge.ageHours, null);
    assert.equal(unknownAge.stale, true);

    assert.equal(svc.factsFromRow(null), null);
    assert.equal(svc.factsFromRow({}), null);
  });

  test('cacheStats reports counts and failure states', async () => {
    const db = fakeDb(async () => ({ rows: [{ symbols: 5, fresh: 3, latest: '2026-12-15T00:00:00.000Z' }] }));
    const svc = new FundamentalsService(db, { now: () => NOW, ttlHours: 168 });
    const stats = await svc.cacheStats();
    assert.deepEqual(stats, {
      available: true,
      symbols: 5,
      fresh: 3,
      stale: 2,
      latestFetchedAt: '2026-12-15T00:00:00.000Z',
      ttlHours: 168,
    });
    assert.equal(new Date(db.calls[0].params[0]).toISOString(), new Date(NOW - 168 * 3600000).toISOString());

    const noDb = await new FundamentalsService(null, { now: () => NOW, ttlHours: 12 }).cacheStats();
    assert.deepEqual(noDb, { available: false, symbols: 0, fresh: 0, stale: 0, latestFetchedAt: null, ttlHours: 12 });

    const broken = await new FundamentalsService(fakeDb(async () => { throw new Error('no table'); }), { now: () => NOW }).cacheStats();
    assert.equal(broken.available, false);
    assert.equal(broken.error, 'no table');
    assert.equal(broken.symbols, 0);
  });
});

describe('FundamentalsService fetchAndStore and syncSymbols', () => {
  test('fetchAndStore merges enrichment, persists a snapshot and labels skipped enrichment', async () => {
    const parsed = { symbol: 'TCS', name: 'Tata Consultancy Services Ltd', source: 'screener.in', fetchMode: 'consolidated', peer: { pe: 20 } };
    const db = fakeDb(async () => ({ rows: [] }));
    const svc = new FundamentalsService(db, { now: () => NOW });
    const calls = { screener: [], yahoo: [] };
    svc.fetchScreenerSnapshot = async sym => { calls.screener.push(sym); return parsed; };
    svc.fetchYahooEnrichment = async sym => {
      calls.yahoo.push(sym);
      return { currentRatio: 1.8, enterpriseValueCr: 50000, fetchedAt: new Date(NOW).toISOString() };
    };

    const out = await svc.fetchAndStore('tcs.ns');
    assert.deepEqual(calls, { screener: ['TCS'], yahoo: ['TCS'] });
    assert.equal(svc._lastScreenerAt, NOW);
    assert.equal(out.symbol, 'TCS');
    assert.equal(out.saved, true);
    assert.equal(out.snapshot.symbol, 'TCS');
    assert.equal(out.snapshot.source, 'screener.in');
    assert.equal(out.snapshot.peer.pe, 20);
    assert.equal(out.snapshot.fetchedAt, new Date(NOW).toISOString());
    assert.deepEqual(out.snapshot.yahoo, { currentRatio: 1.8, enterpriseValueCr: 50000, fetchedAt: new Date(NOW).toISOString() });
    assert.equal(db.calls.length, 1);
    const saved = JSON.parse(db.calls[0].params[1]);
    assert.equal(saved.symbol, 'TCS');
    assert.equal(saved.yahoo.enterpriseValueCr, 50000);

    const svc2 = new FundamentalsService(null, { now: () => NOW });
    svc2.fetchScreenerSnapshot = async () => parsed;
    let yahooCalled = false;
    svc2.fetchYahooEnrichment = async () => { yahooCalled = true; return {}; };
    const noEnrich = await svc2.fetchAndStore('TCS', { enrichYahoo: false });
    assert.equal(yahooCalled, false);
    assert.equal(noEnrich.saved, false);
    assert.deepEqual(noEnrich.snapshot.yahoo, {
      currentRatio: null, enterpriseValueCr: null, fetchedAt: new Date(NOW).toISOString(), error: 'SKIPPED',
    });
  });

  test('fetchAndStore does not persist when Screener fetch fails and records the attempt time', async () => {
    const db = fakeDb(async () => { throw new Error('must not write'); });
    const svc = new FundamentalsService(db, { now: () => NOW });
    svc.fetchScreenerSnapshot = async () => {
      const err = new Error('Screener HTTP 503');
      err.code = 'SCREENER_FETCH_FAILED';
      throw err;
    };
    await assert.rejects(() => svc.fetchAndStore('TCS'), e => e.code === 'SCREENER_FETCH_FAILED');
    assert.equal(svc._lastScreenerAt, NOW);
    assert.equal(db.calls.length, 0);
  });

  test('syncSymbols skips fresh symbols, applies limit to remaining symbols and records deferred', async () => {
    const db = fakeDb(async () => ({ rows: [{ symbol: 'TCS', fetched_at: new Date(NOW - 3600000).toISOString() }] }));
    const sleeps = [];
    const svc = new FundamentalsService(db, { now: () => NOW, throttleMs: 1000, sleep: async ms => { sleeps.push(ms); } });
    svc._lastScreenerAt = NOW;
    const attempted = [];
    svc.fetchAndStore = async sym => { attempted.push(sym); return { symbol: sym, snapshot: {}, saved: true }; };

    const res = await svc.syncSymbols(['tcs.ns', 'TCS', 'INFY', 'WIPRO'], { limit: 1 });
    assert.deepEqual(attempted, ['INFY']);
    assert.equal(res.requested, 3);
    assert.equal(res.skippedFresh, 1);
    assert.equal(res.deferred, 1);
    assert.equal(res.attempted, 1);
    assert.equal(res.stored, 1);
    assert.equal(res.failed, 0);
    assert.equal(res.rateLimited, false);
    assert.deepEqual(res.failures, []);
    assert.equal(res.durationMs, 0);
    assert.equal(res.startedAt, new Date(NOW).toISOString());
    assert.equal(res.finishedAt, new Date(NOW).toISOString());
    assert.equal(svc.lastSync, res);
    assert.equal(svc.isSyncing, false);
    assert.deepEqual(svc.syncStatus(), { isSyncing: false, throttleMs: 1000, ttlHours: 168, lastSync: res });
    assert.equal(db.calls.length, 1);
    assert.match(db.calls[0].sql, /SELECT symbol\s+FROM stock_fundamentals/);
    assert.match(db.calls[0].sql, /fetched_at >= \$2::timestamptz/);
    assert.deepEqual(db.calls[0].params, [['TCS', 'INFY', 'WIPRO'], new Date(NOW - 168 * 3600000).toISOString()]);
  });

  test('freshness probe asks Postgres for fresh symbols only and ignores rows outside the TTL', async () => {
    const db = fakeDb(async () => ({
      rows: [
        { symbol: 'TCS' },
        { symbol: 'OLD', fetched_at: new Date(NOW - 200 * 3600000).toISOString() },
      ],
    }));
    const svc = new FundamentalsService(db, { now: () => NOW });
    const fresh = await svc._freshSymbolSet(['TCS', 'OLD', 'MISSING']);
    assert.deepEqual([...fresh], ['TCS']);
    assert.match(db.calls[0].sql, /fetched_at IS NOT NULL/);
    assert.deepEqual(db.calls[0].params[0], ['TCS', 'OLD', 'MISSING']);
  });

  test('Force ignores freshness and throttle waits with injected sleep', async () => {
    const db = fakeDb(async () => ({ rows: [] }));
    const now = { v: NOW };
    const sleeps = [];
    const svc = new FundamentalsService(db, {
      now: () => now.v,
      throttleMs: 1000,
      sleep: async ms => { sleeps.push(ms); },
    });
    svc._lastScreenerAt = NOW - 400;
    const attempted = [];
    svc.fetchAndStore = async sym => {
      attempted.push(sym);
      now.v += 100;
      svc._lastScreenerAt = now.v;
      return { symbol: sym, snapshot: {}, saved: sym !== 'WIPRO' };
    };

    const res = await svc.syncSymbols(['TCS', 'INFY', 'WIPRO'], { force: true });
    assert.deepEqual(attempted, ['TCS', 'INFY', 'WIPRO']);
    assert.equal(res.requested, 3);
    assert.equal(res.skippedFresh, 0);
    assert.equal(res.deferred, 0);
    assert.equal(res.attempted, 3);
    assert.equal(res.stored, 2);
    assert.equal(res.failed, 0);
    assert.equal(res.durationMs, 300);
    assert.deepEqual(sleeps, [600, 1000, 1000]);
    assert.equal(db.calls.length, 0);
  });

  test('A rate limit stops the batch immediately and records Retry-After', async () => {
    const svc = new FundamentalsService(null, { now: () => NOW, throttleMs: 0 });
    const attempted = [];
    svc.fetchAndStore = async sym => {
      attempted.push(sym);
      const err = new Error('Screener rate limit (HTTP 429)');
      err.code = 'RATE_LIMITED';
      err.retryAfterMs = 300000;
      throw err;
    };
    const res = await svc.syncSymbols(['TCS', 'INFY', 'WIPRO']);
    assert.deepEqual(attempted, ['TCS']);
    assert.equal(res.requested, 3);
    assert.equal(res.attempted, 1);
    assert.equal(res.stored, 0);
    assert.equal(res.failed, 0);
    assert.equal(res.rateLimited, true);
    assert.equal(res.retryAfterMs, 300000);
    assert.deepEqual(res.failures, [{ symbol: 'TCS', code: 'RATE_LIMITED', message: 'Screener rate limit (HTTP 429)' }]);
    assert.equal(res.deferred, 0);
    assert.equal(svc.isSyncing, false);
    assert.equal(svc.lastSync, res);
  });

  test('Ordinary failures continue, count as failed and invoke progress callbacks', async () => {
    const svc = new FundamentalsService(null, { now: () => NOW, throttleMs: 0 });
    const attempted = [];
    const progress = [];
    svc.fetchAndStore = async sym => {
      attempted.push(sym);
      if (sym === 'INFY') {
        const err = new Error('Screener HTTP 404');
        err.code = 'NOT_FOUND';
        throw err;
      }
      return { symbol: sym, snapshot: { name: sym }, saved: sym === 'TCS' };
    };
    const res = await svc.syncSymbols(['TCS', 'INFY', 'WIPRO'], { onProgress: p => progress.push(p) });
    assert.deepEqual(attempted, ['TCS', 'INFY', 'WIPRO']);
    assert.equal(res.attempted, 3);
    assert.equal(res.stored, 1);
    assert.equal(res.failed, 1);
    assert.equal(res.rateLimited, false);
    assert.deepEqual(res.failures, [{ symbol: 'INFY', code: 'NOT_FOUND', message: 'Screener HTTP 404' }]);
    assert.equal(progress.length, 3);
    assert.equal(progress[0].symbol, 'TCS');
    assert.equal(progress[0].saved, true);
    assert.equal(progress[0].index, 1);
    assert.equal(progress[0].total, 3);
    assert.equal(progress[1].symbol, 'INFY');
    assert.equal(progress[1].error, 'Screener HTTP 404');
    assert.equal(progress[1].code, 'NOT_FOUND');
    assert.equal(progress[1].index, 2);
    assert.equal(progress[2].symbol, 'WIPRO');
    assert.equal(progress[2].saved, false);
    assert.equal(progress[2].index, 3);
  });

  test('A busy sync is not re-entered and a pre-aborted signal skips all symbols', async () => {
    const svc = new FundamentalsService(null, { now: () => NOW, throttleMs: 0 });
    svc.isSyncing = true;
    let called = false;
    svc.fetchAndStore = async () => { called = true; return { saved: true }; };
    const busy = await svc.syncSymbols(['TCS']);
    assert.equal(busy.busy, true);
    assert.equal(busy.attempted, 0);
    assert.match(busy.message, /already running/);
    assert.equal(called, false);
    assert.equal(svc.isSyncing, true);

    svc.isSyncing = false;
    const ac = new AbortController();
    ac.abort();
    const aborted = await svc.syncSymbols(['TCS', 'INFY'], { signal: ac.signal });
    assert.equal(aborted.attempted, 0);
    assert.equal(aborted.requested, 2);
    assert.equal(called, false);
    assert.equal(svc.isSyncing, false);
  });

  test('Default throttle, TTL and timeout are bounded and env-overridable', () => {
    const svc = new FundamentalsService(null);
    assert.equal(svc.throttleMs, THROTTLE_DEFAULT);
    assert.equal(svc.ttlHours, 168);
    assert.equal(svc.timeoutMs, 20000);
    assert.equal(svc.ttlMs(), 168 * 3600 * 1000);
    assert.deepEqual(svc.syncStatus(), { isSyncing: false, throttleMs: THROTTLE_DEFAULT, ttlHours: 168, lastSync: null });
  });
});
