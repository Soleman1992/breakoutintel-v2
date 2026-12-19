'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const observationRoutes = require('../src/routes/observations');

function requestJson(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = opts.body === undefined ? null : JSON.stringify(opts.body);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method: opts.method || 'GET',
      headers: {
        connection: 'close',
        ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}),
      },
      agent: false,
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(text) });
        } catch (e) {
          reject(new Error(`Invalid JSON (${res.statusCode}): ${text}`));
        }
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function withServer(service, fn) {
  const app = express();
  app.use(express.json());
  app.use('/observations', observationRoutes(service));
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const base = `http://127.0.0.1:${server.address().port}/observations`;
  try {
    await fn(base);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function codedError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function service(overrides = {}) {
  const calls = [];
  return {
    calls,
    async searchSymbols(q, limit) {
      calls.push(['searchSymbols', q, limit]);
      if (overrides.searchError) throw overrides.searchError;
      return overrides.symbols || [{ symbol: 'TCS', name: 'Tata Consultancy Services Limited' }];
    },
    async list(opts) {
      calls.push(['list', opts]);
      if (overrides.listError) throw overrides.listError;
      return overrides.listData || { items: [], summary: { active: 0 }, bySource: [] };
    },
    async add(input) {
      calls.push(['add', input]);
      if (overrides.addError) throw overrides.addError;
      return overrides.addData || { item: { id: 1, symbol: 'TCS' }, already: false };
    },
    async remove(id) {
      calls.push(['remove', id]);
      if (overrides.removeError) throw overrides.removeError;
      if (overrides.removeNull) return null;
      return { id: Number(id), symbol: 'TCS' };
    },
  };
}

describe('observations routes', () => {
  test('GET /observations returns list without refresh by default', async () => {
    const svc = service({ listData: { items: [{ id: 1, symbol: 'TCS' }], summary: { active: 1 }, bySource: [] } });
    await withServer(svc, async base => {
      const res = await requestJson(`${base}/`);
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.data.items.length, 1);
      assert.deepEqual(svc.calls[0], ['list', { refresh: false }]);
    });
  });

  test('GET /observations?refresh=1 passes refresh flag', async () => {
    const svc = service();
    await withServer(svc, async base => {
      const res = await requestJson(`${base}/?refresh=1`);
      assert.equal(res.status, 200);
      assert.deepEqual(svc.calls[0], ['list', { refresh: true }]);
    });
  });

  test('POST /observations/refresh refreshes and returns list', async () => {
    const svc = service({ listData: { items: [], summary: { active: 0 }, bySource: [], refresh: { attempted: 0, refreshed: 0, failed: 0 } } });
    await withServer(svc, async base => {
      const res = await requestJson(`${base}/refresh`, { method: 'POST', body: {} });
      assert.equal(res.status, 200);
      assert.deepEqual(svc.calls[0], ['list', { refresh: true }]);
      assert.deepEqual(res.body.data.refresh, { attempted: 0, refreshed: 0, failed: 0 });
    });
  });

  test('GET /observations/symbols?q= proxies search', async () => {
    const svc = service({ symbols: [{ symbol: 'TCS', name: 'Tata Consultancy Services Limited' }, { symbol: 'TCSNS', name: 'X' }] });
    await withServer(svc, async base => {
      const res = await requestJson(`${base}/symbols?q=tcs`);
      assert.equal(res.status, 200);
      assert.equal(res.body.data.items.length, 2);
      assert.deepEqual(svc.calls[0], ['searchSymbols', 'tcs', 8]);
    });
  });

  test('POST /observations adds an observation and reports already flag', async () => {
    const svc = service({ addData: { item: { id: 9, symbol: 'TCS', entryPrice: 102 }, already: true } });
    await withServer(svc, async base => {
      const res = await requestJson(`${base}/`, {
        method: 'POST',
        body: { symbol: 'TCS', source: 'qglp-core', sourceLabel: 'QGLP Core', note: 'hi' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.data.already, true);
      assert.equal(res.body.data.item.id, 9);
      assert.deepEqual(svc.calls[0], ['add', { symbol: 'TCS', source: 'qglp-core', sourceLabel: 'QGLP Core', note: 'hi' }]);
    });
  });

  test('POST /observations maps BAD_SYMBOL to 400 and NO_PRICE to 422', async () => {
    const bad = service({ addError: codedError('BAD_SYMBOL', 'bad symbol') });
    await withServer(bad, async base => {
      const res = await requestJson(`${base}/`, { method: 'POST', body: { symbol: '$$$' } });
      assert.equal(res.status, 400);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error, 'bad symbol');
    });
    const noPrice = service({ addError: codedError('NO_PRICE', 'No price data available') });
    await withServer(noPrice, async base => {
      const res = await requestJson(`${base}/`, { method: 'POST', body: { symbol: 'TCS' } });
      assert.equal(res.status, 422);
      assert.equal(res.body.error, 'No price data available');
    });
  });

  test('POST /observations maps NO_DB to 503 and unknown errors to 500', async () => {
    const noDb = service({ listError: codedError('NO_DB', 'no database') });
    await withServer(noDb, async base => {
      const res = await requestJson(`${base}/`);
      assert.equal(res.status, 503);
      assert.equal(res.body.ok, false);
    });
    const boom = service({ listError: new Error('kaboom') });
    await withServer(boom, async base => {
      const res = await requestJson(`${base}/`);
      assert.equal(res.status, 500);
      assert.equal(res.body.error, 'kaboom');
    });
  });

  test('DELETE /observations/:id removes one and 404s when missing', async () => {
    const svc = service();
    await withServer(svc, async base => {
      const res = await requestJson(`${base}/12`, { method: 'DELETE' });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data, { id: 12, symbol: 'TCS' });
      assert.deepEqual(svc.calls[0], ['remove', '12']);
    });
    const missing = service({ removeNull: true });
    await withServer(missing, async base => {
      const res = await requestJson(`${base}/99`, { method: 'DELETE' });
      assert.equal(res.status, 404);
      assert.equal(res.body.ok, false);
    });
    const bad = service({ removeError: codedError('BAD_ID', 'Invalid observation id') });
    await withServer(bad, async base => {
      const res = await requestJson(`${base}/abc`, { method: 'DELETE' });
      assert.equal(res.status, 400);
      assert.equal(res.body.error, 'Invalid observation id');
    });
  });
});
