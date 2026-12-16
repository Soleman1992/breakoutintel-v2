'use strict';

/**
 * Backfill news scoring for every row where ai_scored_at IS NULL.
 *
 * Uses deterministic rules-v1 deliberately — no Claude calls, so a backlog
 * backfill cannot create an unexpected API bill. Idempotent: only unscored
 * rows are selected, scores are written with ai_scored_at, so re-running
 * resumes where it stopped.
 *
 * Usage: npm run news:backfill
 */

require('dotenv').config();

const { Pool } = require('pg');
const NewsIntelligenceService = require('../src/services/newsIntelligence');

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required');
  }

  const dbHost = (() => {
    try { return new URL(process.env.DATABASE_URL).hostname; } catch { return ''; }
  })();
  const localDbHost = ['localhost', '127.0.0.1', 'postgres', 'db'].includes(dbHost);
  const useDbSSL = process.env.DATABASE_SSL === 'false'
    ? false
    : (process.env.DATABASE_SSL === 'true' || !localDbHost);

  const db = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: useDbSSL ? { rejectUnauthorized: false } : false,
    max: 2,
  });

  const news = new NewsIntelligenceService(db, null, null);
  news.claude = null; // deterministic backfill; avoid a large Claude bill
  const total = await news.backfillScores({
    batchSize: 200,
    maxBatches: 200,
    onProgress: ({ batch, scored, total: running }) => {
      console.log(`[Backfill] batch ${batch}: +${scored} (total ${running})`);
    },
  });

  console.log(`[Backfill] complete: ${total} item(s) scored`);
  await db.end();
}

main().catch((e) => {
  console.error('[Backfill] failed:', e.message);
  process.exitCode = 1;
});
