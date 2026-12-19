'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const scannerDirectoryRoutes = require('../src/routes/scannerDirectory');

function requestJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { agent: false, headers: { connection: 'close' } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(body) });
        } catch (e) {
          reject(new Error(`Invalid JSON (${res.statusCode}): ${body}`));
        }
      });
    });
    req.on('error', reject);
  });
}

async function withServer(service, fn) {
  const app = express();
  app.use('/scanner-directory', scannerDirectoryRoutes(service));
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const base = `http://127.0.0.1:${server.address().port}/scanner-directory`;
  try {
    await fn(base);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

function service(overrides = {}) {
  const calls = [];
  return {
    calls,
    async listDirectory() {
      calls.push(['listDirectory']);
      if (overrides.listError) throw new Error(overrides.listError);
      return overrides.listData || { generatedAt: '2026-12-16T00:00:00.000Z', definitions: [] };
    },
    async runSummaries(opts) {
      calls.push(['runSummaries', opts]);
      if (overrides.summaryError) throw new Error(overrides.summaryError);
      return overrides.summaryData || { generatedAt: '2026-12-16T00:00:00.000Z', definitions: [] };
    },
    async runScanner(id, opts) {
      calls.push(['runScanner', id, opts]);
      if (overrides.scannerError) throw new Error(overrides.scannerError);
      if (overrides.scannerNull) return null;
      return overrides.scannerData || { scanner: { id }, matches: [] };
    },
  };
}

describe('scannerDirectory routes', () => {
  test('GET /scanner-directory returns directory metadata', async () => {
    const svc = service({ listData: { generatedAt: '2026-12-16T00:00:00.000Z', definitions: [{ id: 'qglp-core' }] } });
    await withServer(svc, async base => {
      const res = await requestJson(`${base}/`);
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.deepEqual(res.body.data, { generatedAt: '2026-12-16T00:00:00.000Z', definitions: [{ id: 'qglp-core' }] });
    });
    assert.deepEqual(svc.calls, [['listDirectory']]);
  });

  test('GET /scanner-directory/summary forwards refresh flags', async () => {
    const svc = service();
    await withServer(svc, async base => {
      const a = await requestJson(`${base}/summary`);
      assert.equal(a.status, 200);
      assert.equal(a.body.ok, true);
      const b = await requestJson(`${base}/summary?refresh=1`);
      assert.equal(b.status, 200);
      const c = await requestJson(`${base}/summary?refresh=true`);
      assert.equal(c.status, 200);
      const d = await requestJson(`${base}/summary?refresh=0`);
      assert.equal(d.status, 200);
    });
    assert.deepEqual(svc.calls, [
      ['runSummaries', { refresh: false }],
      ['runSummaries', { refresh: true }],
      ['runSummaries', { refresh: true }],
      ['runSummaries', { refresh: false }],
    ]);
  });

  test('GET /scanner-directory/:id and /:id/results normalize the id and pass refresh', async () => {
    const svc = service();
    await withServer(svc, async base => {
      const a = await requestJson(`${base}/minervini-trend-template`);
      assert.equal(a.status, 200);
      assert.equal(a.body.data.scanner.id, 'minervini-trend-template');
      const b = await requestJson(`${base}/oneil-breakout/results?refresh=1`);
      assert.equal(b.status, 200);
      assert.equal(b.body.data.scanner.id, 'oneil-breakout');
      const c = await requestJson(`${base}/DARVAS-BOX-BREAKOUT%20?refresh=true`);
      assert.equal(c.status, 200);
      assert.equal(c.body.data.scanner.id, 'darvas-box-breakout');
      const d = await requestJson(`${base}/oneil-breakout?framework=1`);
      assert.equal(d.status, 200);
    });
    assert.deepEqual(svc.calls, [
      ['runScanner', 'minervini-trend-template', { refresh: false, withFramework: false }],
      ['runScanner', 'oneil-breakout', { refresh: true, withFramework: false }],
      ['runScanner', 'darvas-box-breakout', { refresh: true, withFramework: false }],
      ['runScanner', 'oneil-breakout', { refresh: false, withFramework: true }],
    ]);
  });

  test('unknown scanner ids return 404 before calling the service', async () => {
    const svc = service();
    await withServer(svc, async base => {
      const a = await requestJson(`${base}/not-a-scanner`);
      assert.equal(a.status, 404);
      assert.deepEqual(a.body, { ok: false, error: 'Unknown scanner id' });
      const b = await requestJson(`${base}/not-a-scanner/results`);
      assert.equal(b.status, 404);
      assert.deepEqual(b.body, { ok: false, error: 'Unknown scanner id' });
    });
    assert.deepEqual(svc.calls, []);
  });

  test('a null service result for a known id also returns 404', async () => {
    const svc = service({ scannerNull: true });
    await withServer(svc, async base => {
      const res = await requestJson(`${base}/qglp-core`);
      assert.equal(res.status, 404);
      assert.deepEqual(res.body, { ok: false, error: 'Unknown scanner id' });
    });
    assert.deepEqual(svc.calls, [['runScanner', 'qglp-core', { refresh: false, withFramework: false }]]);
  });

  test('service errors become honest 500 JSON responses', async () => {
    const listSvc = service({ listError: 'directory exploded' });
    await withServer(listSvc, async base => {
      const res = await requestJson(`${base}/`);
      assert.equal(res.status, 500);
      assert.deepEqual(res.body, { ok: false, error: 'directory exploded' });
    });

    const summarySvc = service({ summaryError: 'summary exploded' });
    await withServer(summarySvc, async base => {
      const res = await requestJson(`${base}/summary`);
      assert.equal(res.status, 500);
      assert.deepEqual(res.body, { ok: false, error: 'summary exploded' });
    });

    const scannerSvc = service({ scannerError: 'scanner exploded' });
    await withServer(scannerSvc, async base => {
      const res = await requestJson(`${base}/qglp-core`);
      assert.equal(res.status, 500);
      assert.deepEqual(res.body, { ok: false, error: 'scanner exploded' });
    });
  });
});
