#!/usr/bin/env node
'use strict';

/**
 * backfillBars.js — one-time (or repair) backfill of symbol_bars from Yahoo.
 *
 * Usage:
 *   DATABASE_URL=... node scripts/backfillBars.js
 *   DATABASE_URL=... node scripts/backfillBars.js --limit 50
 *   DATABASE_URL=... node scripts/backfillBars.js --symbols RELIANCE,TCS,INFY
 *   DATABASE_URL=... node scripts/backfillBars.js --range 1y --concurrency 5
 *
 * Only real Yahoo bars are written (no fabrication). Failures are counted and
 * reported; re-running is safe (idempotent upserts).
 */

require('dotenv').config();

const fs   = require('fs');
const path = require('path');
const { Pool } = require('pg');

const MarketDataService = require('../src/services/marketData');
const BarStore = require('../src/services/barStore');
const { UNIVERSE } = require('../src/services/universe');

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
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
    max: 3,
    connectionTimeoutMillis: 20000,
  });

  try {
    // Ensure the table exists even if the app has not booted since migration 015.
    const migration = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'models', 'migrations', '015_symbol_bars.sql'),
      'utf8'
    );
    await db.query(migration);

    const symbolsArg = arg('symbols');
    let symbols = symbolsArg
      ? symbolsArg.split(',').map(s => s.trim()).filter(Boolean)
      : UNIVERSE.map(s => s.sym);
    symbols = [...new Set(symbols.map(s => s.replace(/\.NS$/i, '').toUpperCase()))];

    const limit = parseInt(arg('limit', '0'), 10);
    if (limit > 0) symbols = symbols.slice(0, limit);

    const range = arg('range', '1y');
    const concurrency = Math.max(1, parseInt(arg('concurrency', process.env.BAR_SYNC_BATCH || '5'), 10));
    const delayMs = Math.max(0, parseInt(arg('delay', process.env.BAR_SYNC_DELAY_MS || '600'), 10));

    console.log(`[Backfill] symbols=${symbols.length} range=${range} concurrency=${concurrency}`);

    const mds = new MarketDataService(null, null); // live Yahoo only
    const store = new BarStore(db);

    let updated = 0, empty = 0, failed = 0, rows = 0;
    const started = Date.now();

    for (let i = 0; i < symbols.length; i += concurrency) {
      const batch = symbols.slice(i, i + concurrency);
      const fetched = await Promise.allSettled(
        batch.map(sym => mds._fetchYahooOHLCV(`${sym}.NS`, '1d', range))
      );

      for (let j = 0; j < batch.length; j++) {
        const res = fetched[j];
        if (res.status !== 'fulfilled' || !Array.isArray(res.value) || !res.value.length) {
          empty++;
          continue;
        }
        const written = await store.upsertDaily(batch[j], res.value, 'yahoo');
        if (written > 0) { updated++; rows += written; }
        else failed++;
      }

      const done = Math.min(i + concurrency, symbols.length);
      if (done % 50 === 0 || done === symbols.length) {
        console.log(`[Backfill] ${done}/${symbols.length} — updated=${updated} rows=${rows} empty=${empty} failed=${failed}`);
      }
      if (done < symbols.length && delayMs > 0) {
        await new Promise(r => setTimeout(r, delayMs));
      }
    }

    const fresh = await store.freshness();
    console.log(`[Backfill] Done in ${Math.round((Date.now() - started) / 1000)}s — ` +
      `updated=${updated} empty=${empty} failed=${failed} rows=${rows}`);
    console.log(`[Backfill] Store: ${JSON.stringify(fresh)}`);
    process.exitCode = updated > 0 ? 0 : 1;
  } catch (e) {
    console.error('[Backfill] Failed:', e.message);
    process.exitCode = 1;
  } finally {
    await db.end();
  }
}

main();
