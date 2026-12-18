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
 * The Render free instance may be asleep (cold-start 503s) and the public
 * onrender.com edge occasionally throws Cloudflare 429 challenges at runner
 * IPs, so every app call is retried and we wait for /health before starting.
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
const UA = 'breakoutintel-fundamentals-fill/1.0 (+https://github.com/Soleman1992/breakoutintel-v2)';

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function apiOnce(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${SECRET}`,
      Accept: 'application/json',
      'User-Agent': UA,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON error body */ }
  return { status: res.status, json, text };
}

// Retry transient failures: network errors, Render cold-start 503s and
// Cloudflare 429/502/504 challenge pages.
async function api(method, path, body) {
  const delays = [5000, 15000, 30000];
  let last = null;
  for (let i = 0; i <= delays.length; i++) {
    try {
      last = await apiOnce(method, path, body);
    } catch (e) {
      last = { status: 0, json: null, text: e.message };
    }
    const transient = last.status === 0 || last.status === 429 || last.status === 502
      || last.status === 503 || last.status === 504;
    if (!transient) return last;
    if (i < delays.length) {
      console.log(`transient HTTP ${last.status || 'ERR'} on ${method} ${path}; retrying in ${delays[i] / 1000}s`);
      await sleep(delays[i]);
    }
  }
  return last;
}

async function waitForService() {
  for (let i = 0; i < 24; i++) {
    let status = 0;
    try {
      const res = await fetch(`${BASE}/health`, {
        headers: { Accept: 'application/json', 'User-Agent': UA },
        signal: AbortSignal.timeout(20000),
      });
      status = res.status;
      if (res.ok) {
        if (i > 0) console.log(`service ready after ~${i * 5}s`);
        return true;
      }
    } catch {
      status = 0;
    }
    console.log(`service not ready (HTTP ${status || 'ERR'}); waiting 5s (attempt ${i + 1}/24)`);
    await sleep(5000);
  }
  return false;
}

(async () => {
  if (!SECRET) {
    console.error('CRON_SECRET env var is required');
    process.exit(2);
  }

  const svc = new FundamentalsService(null);
  svc.throttleMs = THROTTLE_MS;

  if (!await waitForService()) {
    console.log('SKIPPED: app service unreachable (asleep or edge-blocked); next scheduled run will retry');
    process.exit(0);
  }

  const next = await api('GET', `/cron/fundamentals/next?limit=${COUNT}`);
  if (next.status !== 200 || !next.json || !next.json.ok) {
    console.log(`SKIPPED: next-symbols unavailable (HTTP ${next.status}); next scheduled run will retry`);
    process.exit(0);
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
