#!/usr/bin/env node
'use strict';

/**
 * syncFundamentals.js — politely throttled, resumable Screener fundamentals sync.
 *
 * Usage:
 *   DATABASE_URL=... node scripts/syncFundamentals.js
 *   DATABASE_URL=... node scripts/syncFundamentals.js --limit 20
 *   DATABASE_URL=... node scripts/syncFundamentals.js --symbols TCS,HDFCBANK,INFY
 *   DATABASE_URL=... node scripts/syncFundamentals.js --force --limit 10
 *   DATABASE_URL=... node scripts/syncFundamentals.js --throttle-ms 5000 --no-yahoo
 *
 * Without --force, only missing/stale cache symbols are attempted. The default
 * Screener pacing is 4.5s between page requests. If Screener signals a rate
 * limit the run stops immediately and can be resumed later. Only real fetched
 * values are stored; missing fields remain null.
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const FundamentalsService = require('../src/services/fundamentalsService');
const { UNIVERSE } = require('../src/services/universe');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function flag(name) {
  return process.argv.includes(`--${name}`);
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL is required (set it in the environment).');
    process.exit(1);
  }

  const host = (() => {
    try { return new URL(process.env.DATABASE_URL).hostname; } catch { return ''; }
  })();
  const localHost = ['localhost', '127.0.0.1', 'postgres', 'db'].includes(host);
  const useSSL = process.env.DATABASE_SSL === 'false'
    ? false
    : (process.env.DATABASE_SSL === 'true' || !localHost);

  const db = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: useSSL ? { rejectUnauthorized: false } : false,
    max: 2,
    connectionTimeoutMillis: 20000,
  });

  try {
    const migration = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'models', 'migrations', '017_fundamentals_cache.sql'),
      'utf8'
    );
    await db.query(migration);

    const symbolsArg = arg('symbols');
    let symbols = symbolsArg
      ? symbolsArg.split(',').map(s => s.trim()).filter(Boolean)
      : UNIVERSE.map(u => u.sym);

    const limitRaw = parseInt(arg('limit', '0'), 10);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 0;
    const throttleRaw = parseInt(arg('throttle-ms', process.env.FUNDAMENTALS_THROTTLE_MS || ''), 10);
    const throttleMs = Number.isFinite(throttleRaw) ? throttleRaw : 4500;
    const force = flag('force');
    const enrichYahoo = !flag('no-yahoo');

    const svc = new FundamentalsService(db, { throttleMs });
    console.log(`[Fundamentals] requested=${symbols.length} limit=${limit || 'all'} force=${force} yahoo=${enrichYahoo} throttleMs=${throttleMs} ttlHours=${svc.ttlHours}`);

    const result = await svc.syncSymbols(symbols, {
      limit,
      force,
      enrichYahoo,
      onProgress: (p) => {
        if (p.error) {
          console.warn(`[Fundamentals] ${p.index}/${p.total} ${p.symbol} FAILED (${p.code}): ${p.message}`);
        } else {
          const y = p.snapshot?.yahoo || {};
          console.log(`[Fundamentals] ${p.index}/${p.total} ${p.symbol} ${p.saved ? 'stored' : 'fetched-not-saved'}`
            + ` mode=${p.snapshot?.fetchMode || 'unknown'}`
            + ` currentRatio=${y.currentRatio ?? 'n/a'} evCr=${y.enterpriseValueCr != null ? Math.round(y.enterpriseValueCr) : 'n/a'}`
            + (y.error ? ` yahoo=${y.error}` : ''));
        }
      },
    });

    if (result.rateLimited) {
      const secs = result.retryAfterMs != null ? Math.ceil(result.retryAfterMs / 1000) : Math.ceil(300);
      console.warn(`[Fundamentals] STOPPED at Screener rate limit. Retry after ~${secs}s. No data was fabricated.`);
    }
    console.log(`[Fundamentals] Done in ${(result.durationMs / 1000).toFixed(1)}s — requested=${result.requested} skippedFresh=${result.skippedFresh} deferred=${result.deferred} attempted=${result.attempted} stored=${result.stored} failed=${result.failed} rateLimited=${result.rateLimited}`);
    if (result.failures.length) {
      console.log(`[Fundamentals] Failures (${result.failures.length}):`);
      for (const f of result.failures) console.log(`  - ${f.symbol}: ${f.code} ${f.message}`);
    }
    process.exitCode = result.rateLimited || result.failed > 0 ? 1 : 0;
  } catch (e) {
    console.error('[Fundamentals] Sync failed:', e.message);
    process.exitCode = 1;
  } finally {
    await db.end().catch(() => {});
  }
}

main();
