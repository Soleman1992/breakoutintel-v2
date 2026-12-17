#!/usr/bin/env node
'use strict';

/**
 * fundamentalsFill.js — external fundamentals fetcher.
 *
 * Runs on a machine with a different egress IP than Render (e.g. a GitHub
 * Actions runner or a local dev machine). It claims a slice of missing/stale
 * symbols from the app, fetches each company page from Screener.in + Yahoo
 * enrichment using the repo's own parser/service, then POSTs the parsed
 * snapshot back to /cron/fundamentals/ingest for persistence.
 *
 * Env:
 *   CRON_SECRET                required — bearer token for the app endpoints
 *   APP_URL                    default https://breakoutintel-v2.onrender.com
 *   COUNT                      symbols per invocation (1-25, default 8)
 *   FUNDAMENTALS_THROTTLE_MS   pause between symbols in ms (default 3500)
 */

const FundamentalsService = require('../src/services/fundamentalsService');

const BASE = (process.env.APP_URL || 'https://breakoutintel-v2.onrender.com').replace(/\/+$/, '');
const SECRET = process.env.CRON_SECRET || '';
const COUNT = Math.min(Math.max(parseInt(process.env.COUNT || '8', 10) || 8, 1), 25);
const THROTTLE_MS = Math.max(0, parseInt(process.env.FUNDAMENTALS_THROTTLE_MS || '3500', 10) || 0);

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${SECRET}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, json, text };
}

(async () => {
  if (!SECRET) {
    console.error('CRON_SECRET env var is required');
    process.exit(2);
  }

  const svc = new FundamentalsService(null);
  svc.throttleMs = THROTTLE_MS;

  const next = await api('GET', `/cron/fundamentals/next?limit=${COUNT}`);
  if (next.status !== 200 || !next.json || !next.json.ok) {
    console.error(`next-symbols failed: HTTP ${next.status} ${String(next.text).slice(0, 300)}`);
    process.exit(1);
  }
  const symbols = next.json.symbols || [];
  console.log(`coverage: fresh=${next.json.fresh}/${next.json.total} missing=${next.json.missing} claimed=${next.json.claimed}; picked ${symbols.length}`);
  if (!symbols.length) {
    console.log('nothing to do');
    return;
  }

  let stored = 0;
  let failed = 0;
  let rateLimited = false;
  for (const sym of symbols) {
    const startedAt = Date.now();
    try {
      const parsed = await svc.fetchScreenerSnapshot(sym);
      let yahoo = { currentRatio: null, enterpriseValueCr: null, fetchedAt: new Date().toISOString(), error: 'SKIPPED' };
      try {
        yahoo = await svc.fetchYahooEnrichment(sym);
      } catch (e) {
        yahoo = { currentRatio: null, enterpriseValueCr: null, fetchedAt: new Date().toISOString(), error: e.code || 'YAHOO_FETCH_FAILED' };
      }
      const snapshot = { ...parsed, symbol: sym, yahoo, fetchedAt: new Date().toISOString() };
      const r = await api('POST', '/cron/fundamentals/ingest', { symbol: sym, snapshot });
      if (r.status === 200 && r.json && r.json.ok && r.json.saved) {
        stored++;
        console.log(`stored ${sym} (${Date.now() - startedAt}ms)`);
      } else {
        failed++;
        console.log(`ingest rejected ${sym}: HTTP ${r.status} ${String(r.text).slice(0, 200)}`);
      }
    } catch (e) {
      if (e.code === 'RATE_LIMITED') {
        rateLimited = true;
        console.log(`rate-limited at ${sym}; stopping this batch`);
        break;
      }
      failed++;
      console.log(`failed ${sym}: ${e.code || 'ERROR'} ${e.message}`);
    }
    if (THROTTLE_MS) await svc.sleep(THROTTLE_MS);
  }
  console.log(`summary: stored=${stored} failed=${failed} rateLimited=${rateLimited} of ${symbols.length}`);
  process.exit(0);
})().catch(e => {
  console.error('fatal:', e.message);
  process.exit(1);
});
