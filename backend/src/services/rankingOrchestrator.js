/**
 * rankingOrchestrator.js — Phase 5: The Ranking Pipeline
 *
 * Scheduled job that:
 *   1. Loads stock universe (Nifty 100 + Midcap 150 + Smallcap 250 + Microcap 250 ≈ 750 stocks)
 *   2. Fetches live constituents from NSE API (falls back to hardcoded list)
 *   3. Applies category-specific liquidity + RS filters
 *   4. Fans out 5 engines across eligible stocks in controlled batches
 *   5. Runs consensus engine on each stock's 5 engine results
 *   6. Persists ranked snapshots to PostgreSQL (Supabase) + Redis Sorted Sets
 *   7. Broadcasts tier-change deltas via WebSocket
 *
 * Scheduling (setInterval, no external cron dependency):
 *   EOD scan:    fires once daily at 16:30 IST (full universe, all TFs)
 *   Intraday:    fires every 4H during market hours (4H scores only, fast path)
 *
 * Render free-tier friendly:
 *   - Batch size 5 concurrent (Yahoo Finance rate limit protection)
 *   - 600ms delay between batches
 *   - Redis OHLCV cache absorbs repeat runs within TTL window
 *   - DB writes use upsert; Redis writes are idempotent
 */

'use strict';

const axios  = require('axios');
const { CATEGORIES, FALLBACK_TICKERS, toYahooSymbol, detectCategory } = require('../engines/universeConfig');

// ── Engines ───────────────────────────────────────────────────────────────────
const emaVol    = require('../engines/emaVolEngine');
const lux       = require('../engines/luxAlgoEngine');
const ts        = require('../engines/trendSpiderEngine');
const cp        = require('../engines/chartPrimeEngine');
const aa        = require('../engines/algoAlphaEngine');
const consensus = require('../engines/consensusEngine');

// ── NSE request headers (mirrors MarketDataService) ───────────────────────────
const NSE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  'Accept': 'application/json',
  'Referer': 'https://www.nseindia.com/',
};

// ── Redis key schema ──────────────────────────────────────────────────────────
const REDIS_KEYS = {
  scanMeta:     (runId) => `scan:run:${runId}`,
  scanLatest:   'scan:latest',
  rankAll:      'rankings:all',          // SORTED SET — consensus score
  rankCategory: (cat)  => `rankings:${cat.toLowerCase()}`,
  rankTier:     (tier) => `rankings:tier:${tier}`,
  rejects:      'rankings:rejects',      // HASH ticker -> reject record
  stockRecord:  (ticker) => `stock:${ticker}:consensus`,
  stockReject:  (ticker) => `stock:${ticker}:rejected`,
};

const SCAN_CONCURRENCY   = 5;    // concurrent stocks (Yahoo rate limit protection)
const BATCH_DELAY_MS     = 600;  // ms between batches
const STOCK_RECORD_TTL   = 86400; // 24h — full consensus record per stock
const RANKINGS_TTL       = 86400; // 24h — sorted sets

// IST timezone offset in ms (UTC+5:30)
const IST_OFFSET_MS = 5.5 * 3600 * 1000;

// ── Orchestrator class ────────────────────────────────────────────────────────

class RankingOrchestrator {

  /**
   * @param {Object} marketDataService — instance of MarketDataService (for fetchMTFOHLCV)
   * @param {Object} db               — pg Pool instance (Supabase/PostgreSQL)
   * @param {Object} redisClient      — redis client instance
   * @param {Object} wss              — optional WebSocket server for live deltas
   */
  constructor(marketDataService, db, redisClient, wss = null) {
    this.mds   = marketDataService;
    this.db    = db;
    this.redis = redisClient;
    this.wss   = wss;

    this.isRunning     = false;
    this.lastRunId     = null;
    this.lastRunAt     = null;
    this.schedulerRef  = null;
    this._lastAttemptAt = 0;

    // NSE session cookies (refreshed every 30 min)
    this.nseSession  = null;
    this._refreshNSESession();
  }

  // ── NSE session ─────────────────────────────────────────────────────────────

  async _refreshNSESession() {
    try {
      const resp = await axios.get('https://www.nseindia.com/', {
        headers: NSE_HEADERS, timeout: 10000,
      });
      const cookies = resp.headers['set-cookie'];
      if (cookies) this.nseSession = cookies.map(c => c.split(';')[0]).join('; ');
    } catch (e) {
      console.warn('[Orchestrator] NSE session refresh failed:', e.message);
    }
    setTimeout(() => this._refreshNSESession(), 30 * 60 * 1000);
  }

  // ── Step 1: Universe loading ─────────────────────────────────────────────────

  /**
   * Load constituents for a single NSE index category.
   * Returns array of { ticker, yahooSymbol, category, sector }.
   */
  async _loadCategoryFromNSE(categoryKey) {
    const cat   = CATEGORIES[categoryKey];
    const index = encodeURIComponent(cat.nseIndex);
    const url   = `https://www.nseindia.com/api/equity-stockIndices?index=${index}`;

    try {
      const resp = await axios.get(url, {
        headers: { ...NSE_HEADERS, Cookie: this.nseSession || '' },
        timeout: 15000,
      });
      const data = resp.data?.data;
      if (!Array.isArray(data) || !data.length) throw new Error('Empty payload');

      return data
        .filter(s => s.symbol && s.symbol !== cat.nseIndex) // exclude the index row itself
        .map(s => ({
          ticker:      s.symbol,
          yahooSymbol: toYahooSymbol(s.symbol),
          category:    categoryKey,
          sector:      s.meta?.industry || 'Unknown',
          lastPrice:   s.lastPrice || 0,
          pChange:     s.pChange   || 0,
          // Approximate ADV from NSE data (totalTradedValue in Lakh → divide by 100 for Cr)
          advEstCr:    (s.totalTradedValue || 0) / 100,
        }));
    } catch (e) {
      console.warn(`[Universe] NSE fetch failed for ${cat.nseIndex}: ${e.message} — using fallback`);
      return null; // signal fallback needed
    }
  }

  /**
   * Load the full universe across all four categories.
   * NSE API is primary; hardcoded FALLBACK_TICKERS used per-category on failure.
   */
  async loadUniverse() {
    console.log('[Universe] Loading stock universe...');
    const universe = [];

    for (const categoryKey of Object.keys(CATEGORIES)) {
      let stocks = await this._loadCategoryFromNSE(categoryKey);

      if (!stocks) {
        // Fallback: use hardcoded tickers for this category
        const fallback = FALLBACK_TICKERS[categoryKey] || [];
        stocks = fallback.map(ticker => ({
          ticker,
          yahooSymbol: toYahooSymbol(ticker),
          category:    categoryKey,
          sector:      'Unknown',
          lastPrice:   0,
          pChange:     0,
          advEstCr:    0,
        }));
        console.log(`[Universe] ${categoryKey}: using ${stocks.length} fallback tickers`);
      } else {
        console.log(`[Universe] ${categoryKey}: ${stocks.length} stocks from NSE`);
      }

      universe.push(...stocks);
    }

    // Deduplicate by ticker (a stock may appear in multiple index responses)
    const seen = new Set();
    const deduped = universe.filter(s => {
      if (seen.has(s.ticker)) return false;
      seen.add(s.ticker);
      return true;
    });

    console.log(`[Universe] Total unique stocks: ${deduped.length}`);
    return deduped;
  }

  // ── Step 2: Universe filters ──────────────────────────────────────────────────

  /**
   * Apply category-specific liquidity filters.
   * Returns { eligible, rejected } where each is an array of stock objects.
   * Stocks from NSE API have advEstCr from today's data.
   * Fallback stocks skip ADV filter (can't estimate without live data).
   */
  applyFilters(stocks) {
    const eligible = [];
    const rejected = [];

    for (const stock of stocks) {
      const cat    = CATEGORIES[stock.category];
      const reason = this._filterReason(stock, cat);

      if (reason) {
        rejected.push({ ...stock, rejectReason: reason });
      } else {
        eligible.push(stock);
      }
    }

    console.log(`[Filter] Eligible: ${eligible.length} | Rejected: ${rejected.length}`);
    return { eligible, rejected };
  }

  _filterReason(stock, cat) {
    // If ADV estimate is available (from NSE live fetch), apply ADV filter
    if (stock.advEstCr > 0 && stock.advEstCr < cat.minADV) {
      return `adv_too_low (est ₹${stock.advEstCr.toFixed(1)} Cr < ₹${cat.minADV} Cr)`;
    }
    // Price sanity (skip stocks under ₹5 — penny stocks / corporate actions)
    if (stock.lastPrice > 0 && stock.lastPrice < 5) {
      return 'price_below_5';
    }
    return null; // eligible
  }

  // ── Step 3: Process a single stock ───────────────────────────────────────────

  async _processStock(stock) {
    const { ticker, yahooSymbol, category } = stock;
    try {
      // Fetch MTF OHLCV (cached by MarketDataService with tiered TTLs)
      const mtfData = await this.mds.fetchMTFOHLCV(ticker);

      // Check data quality — need at least 20 daily bars
      if (!mtfData.D || mtfData.D.length < 20) {
        return { ticker, category, ok: false, rejectReason: 'insufficient_daily_data' };
      }

      // Run all 5 engines
      const engineResults = [
        emaVol.compute(mtfData),
        lux.compute(mtfData),
        ts.compute(mtfData),
        cp.compute(mtfData),
        aa.compute(mtfData),
      ];

      // Run consensus
      const result = consensus.run(engineResults, { ticker });

      return {
        ...result,
        ticker,
        yahooSymbol,
        category,
        sector: stock.sector,
        lastPrice: stock.lastPrice || mtfData.D.at(-1)?.c || 0,
      };
    } catch (e) {
      console.warn(`[Stock] ${ticker} failed:`, e.message);
      return { ticker, category, ok: false, rejectReason: `engine_error: ${e.message}` };
    }
  }

  // ── Step 4: Batch processor ───────────────────────────────────────────────────

  async _runBatch(stocks) {
    const results = [];
    let processed = 0;

    for (let i = 0; i < stocks.length; i += SCAN_CONCURRENCY) {
      const batch   = stocks.slice(i, i + SCAN_CONCURRENCY);
      const settled = await Promise.allSettled(batch.map(s => this._processStock(s)));

      settled.forEach((r, idx) => {
        if (r.status === 'fulfilled') {
          results.push(r.value);
        } else {
          results.push({ ticker: batch[idx].ticker, category: batch[idx].category, ok: false, rejectReason: r.reason?.message || 'unknown' });
        }
      });

      processed += batch.length;
      if (processed % 25 === 0) {
        console.log(`[Orchestrator] Progress: ${processed}/${stocks.length} stocks processed`);
      }

      // Rate limit protection: pause between batches
      if (i + SCAN_CONCURRENCY < stocks.length) {
        await new Promise(r => setTimeout(r, BATCH_DELAY_MS));
      }
    }

    return results;
  }

  // ── Step 5: Persist results ───────────────────────────────────────────────────

  async _safeRedisOp(fn) {
    try {
      if (!this.redis?.isReady) return;
      return await fn();
    } catch (e) {
      console.warn('[Redis] Operation failed:', e.message);
    }
  }

  async persistResults(allResults, runId, tierMeta = null) {
    // A stock is "evaluated" when the consensus engine produced a score (this
    // includes tier REJECT). Only non-REJECT tiers are qualified/intraday
    // candidates. Failed fetches/engine errors never have a score and go to the
    // reject bucket only. runScan() re-tiers records with calibrateRun() before
    // calling this, so tier/rejected are final here.
    const evaluated = allResults.filter(r => r.ok && r.consensusScore != null);
    const accepted  = evaluated.filter(r => r.tier && r.tier !== 'REJECT' && !r.rejected);
    const rejected  = allResults.filter(r => !r.ok || r.consensusScore == null || r.tier === 'REJECT' || r.rejected);

    console.log(`[Persist] Evaluated: ${evaluated.length} | Qualified: ${accepted.length} | Rejected/failed: ${rejected.length}`);

    // ── Redis Sorted Sets ───────────────────────────────────────────────────
    await this._safeRedisOp(async () => {
      const pipeline = this.redis.multi();

      // Clear previous snapshots
      pipeline.del(REDIS_KEYS.rankAll);
      for (const cat of Object.keys(CATEGORIES)) {
        pipeline.del(REDIS_KEYS.rankCategory(cat));
      }
      for (const tier of ['S', 'A', 'B', 'C']) {
        pipeline.del(REDIS_KEYS.rankTier(tier));
      }
      pipeline.del(REDIS_KEYS.rejects);
      await pipeline.exec();

      // Write new rankings
      for (const r of accepted) {
        const score  = r.consensusScore;
        const member = r.ticker;
        const record = JSON.stringify(r);

        // All stocks combined set
        await this.redis.zAdd(REDIS_KEYS.rankAll, { score, value: member });

        // Per-category set
        await this.redis.zAdd(REDIS_KEYS.rankCategory(r.category), { score, value: member });

        // Per-tier set
        if (r.tier && r.tier !== 'REJECT') {
          await this.redis.zAdd(REDIS_KEYS.rankTier(r.tier), { score, value: member });
        }

        // Full record per stock (TTL 24h)
        await this.redis.setEx(REDIS_KEYS.stockRecord(r.ticker), STOCK_RECORD_TTL, record);
        await this.redis.del(REDIS_KEYS.stockReject(r.ticker));
      }

      // Cache rejected stocks with reason (survives latest-run Redis clears)
      for (const r of rejected) {
        if (!r.ticker) continue;
        const signal = r.signal === 'BUY' || r.signal === 'SELL' ? r.signal : 'WAIT';
        const rejectReason = r.rejectReason || (r.tier === 'REJECT' ? 'tier_gate' : 'not_evaluated');
        const signalWhy = r.signalWhy ||
          `WAIT: ${rejectReason}${r.rejectDetail ? ` — ${r.rejectDetail}` : ''}`;
        const rejectRecord = JSON.stringify({
          ticker: r.ticker,
          category: r.category || null,
          sector: r.sector || null,
          tier: r.tier || 'REJECT',
          consensusScore: r.consensusScore ?? null,
          direction: r.direction || null,
          signal,
          signalWhy,
          agreementCount: r.agreementCount ?? null,
          agreementPct: r.agreementPct ?? null,
          confidenceScore: r.confidenceScore ?? null,
          institutionalProb: r.institutionalProb ?? null,
          breakoutProb: r.breakoutProb ?? null,
          falseBORisk: r.falseBORisk ?? null,
          rejectReason,
          rejectDetail: r.rejectDetail || null,
          runId,
          at: new Date().toISOString(),
        });
        const evaluatedReject = r.ok && r.consensusScore != null;
        await this.redis.setEx(
          REDIS_KEYS.stockReject(r.ticker),
          STOCK_RECORD_TTL,
          evaluatedReject ? JSON.stringify({ ...r, signal, signalWhy, rejectReason, rejected: true }) : rejectRecord
        );
        await this.redis.hSet(REDIS_KEYS.rejects, r.ticker, rejectRecord);
        // A ticker rejected by the latest scan must not keep serving a stale
        // accepted snapshot from an earlier run.
        await this.redis.del(REDIS_KEYS.stockRecord(r.ticker));
      }
      await this.redis.expire(REDIS_KEYS.rejects, STOCK_RECORD_TTL);

      // Run metadata
      const meta = {
        runId,
        completedAt:   Date.now(),
        totalProcessed: allResults.length,
        evaluated:     evaluated.length,
        accepted:      accepted.length,
        rejected:      rejected.length,
        tierCounts: {
          S: accepted.filter(r => r.tier === 'S').length,
          A: accepted.filter(r => r.tier === 'A').length,
          B: accepted.filter(r => r.tier === 'B').length,
          C: accepted.filter(r => r.tier === 'C').length,
        },
        tierCalibration: tierMeta,
      };
      await this.redis.setEx(REDIS_KEYS.scanMeta(runId), STOCK_RECORD_TTL, JSON.stringify(meta));
      await this.redis.set(REDIS_KEYS.scanLatest, JSON.stringify(meta));
    });

    // ── Supabase (pg) persistence ───────────────────────────────────────────
    // consensus_results.run_id has an FK to scan_runs.run_id. The scan_runs row
    // MUST be inserted first or every result insert fails with a foreign-key
    // violation. That was silently swallowed before, which is why Redis held a
    // fresh snapshot while /rankings/validate kept reading a months-old DB run.
    if (this.db) {
      let client = null;
      try {
        client = typeof this.db.connect === 'function' ? await this.db.connect() : this.db;
        if (client !== this.db) await client.query('BEGIN');

        await client.query(`
          INSERT INTO scan_runs (run_id, universe_size, accepted, rejected, tier_counts, completed_at)
          VALUES ($1, $2, $3, $4, $5, NOW())
          ON CONFLICT (run_id) DO UPDATE SET
            universe_size = EXCLUDED.universe_size,
            accepted      = EXCLUDED.accepted,
            rejected      = EXCLUDED.rejected,
            tier_counts   = EXCLUDED.tier_counts,
            completed_at  = EXCLUDED.completed_at
        `, [
          runId,
          allResults.length,
          accepted.length,
          rejected.length,
          JSON.stringify({
            S: accepted.filter(r => r.tier === 'S').length,
            A: accepted.filter(r => r.tier === 'A').length,
            B: accepted.filter(r => r.tier === 'B').length,
            C: accepted.filter(r => r.tier === 'C').length,
          }),
        ]);

        // Persist every evaluated stock, including tier REJECT, so the DB is a
        // full audit trail and validation sees the same population as Redis.
        for (const r of evaluated) {
          await client.query(`
            INSERT INTO consensus_results (
              run_id, ticker, category, sector, last_price,
              consensus_score, tier, direction,
              agreement_pct, confidence_score,
              institutional_prob, trend_continuation_prob,
              breakout_prob, false_bo_risk,
              quality_dims, engine_scores, explain_data,
              created_at
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW())
            ON CONFLICT (run_id, ticker)
            DO UPDATE SET
              consensus_score        = EXCLUDED.consensus_score,
              tier                   = EXCLUDED.tier,
              direction              = EXCLUDED.direction,
              agreement_pct          = EXCLUDED.agreement_pct,
              confidence_score       = EXCLUDED.confidence_score,
              institutional_prob     = EXCLUDED.institutional_prob,
              trend_continuation_prob = EXCLUDED.trend_continuation_prob,
              breakout_prob          = EXCLUDED.breakout_prob,
              false_bo_risk          = EXCLUDED.false_bo_risk,
              quality_dims           = EXCLUDED.quality_dims,
              engine_scores          = EXCLUDED.engine_scores,
              explain_data           = EXCLUDED.explain_data
          `, [
            runId,
            r.ticker,
            r.category,
            r.sector || 'Unknown',
            r.lastPrice || 0,
            r.consensusScore,
            r.tier,
            r.direction,
            r.agreementPct,
            r.confidenceScore,
            r.institutionalProb,
            r.trendContinuationProb,
            r.breakoutProb,
            r.falseBORisk,
            JSON.stringify(r.qualityDims   || {}),
            JSON.stringify(r.engines       || {}),
            JSON.stringify(r.explain       || {}),
          ]);
        }

        if (client !== this.db) await client.query('COMMIT');
        console.log(`[Persist] PostgreSQL complete — run ${runId}, ${evaluated.length} evaluated rows`);
      } catch (e) {
        if (client && client !== this.db) {
          try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
        }
        if (e.message?.includes('does not exist')) {
          console.warn('[Persist] DB table not found — run Phase 6 migration. Redis data is live.');
        } else {
          console.warn('[Persist] DB write failed:', e.message);
        }
      } finally {
        if (client && client !== this.db && typeof client.release === 'function') client.release();
      }
    }

    // ── WebSocket broadcast — tier changes ─────────────────────────────────
    if (this.wss) {
      try {
        const tierS = accepted.filter(r => r.tier === 'S').map(r => ({
          ticker: r.ticker, category: r.category, score: r.consensusScore, tier: r.tier,
        }));
        const delta = JSON.stringify({ type: 'rankings_update', runId, tierS });
        this.wss.clients?.forEach(client => {
          if (client.readyState === 1) client.send(delta);
        });
      } catch (e) { /* non-fatal */ }
    }

    return accepted;
  }

  // ── Main scan pipeline ────────────────────────────────────────────────────────

  /**
   * Full scan: universe → filter → engines → consensus → persist.
   * @param {Object} opts — { dryRun: bool }
   *
   * Category-filtered scans are intentionally unsupported: persistResults
   * replaces the entire latest snapshot, so scanning only a subset would wipe
   * other categories while presenting a partial run as current.
   */
  async runScan(opts = {}) {
    if (this.isRunning) {
      console.log('[Orchestrator] Scan already running — skipping');
      return null;
    }

    this.isRunning = true;
    this._lastAttemptAt = Date.now();
    const runId    = `run_${Date.now()}`;
    const started  = Date.now();
    console.log(`[Orchestrator] ── Scan started — runId: ${runId} ──`);

    try {
      // Step 1: Load universe
      const universe = await this.loadUniverse();

      // Step 2: Apply filters
      const { eligible, rejected: filteredOut } = this.applyFilters(universe);

      if (opts.dryRun) {
        console.log(`[Orchestrator] Dry run — eligible: ${eligible.length}, would process`);
        this.isRunning = false;
        return { dryRun: true, eligible: eligible.length, universe: universe.length };
      }

      // Step 3+4: Process all eligible stocks
      const allResults = await this._runBatch(eligible);

      // Add filtered-out stocks as rejected records
      filteredOut.forEach(s => allResults.push({
        ticker: s.ticker, category: s.category, ok: false, rejectReason: s.rejectReason,
      }));

      // Step 5a: Calibrate tiers against this run's own score distribution.
      // Absolute gates are unreachable with the current engine score band, so
      // raw run() tiers would publish an all-REJECT ranking (or nothing at all
      // once REJECT rows are filtered). Calibration is deterministic and keeps
      // absolute quality floors. Small samples fall back to absolute gates.
      const calibration = consensus.calibrateRun(allResults);
      const calibratedResults = calibration.results;
      if (calibration.meta) {
        console.log(`[Orchestrator] Tier calibration: ${calibration.meta.method}` +
          (calibration.meta.cutoffs
            ? ` — S≥${calibration.meta.cutoffs.S} A≥${calibration.meta.cutoffs.A} ` +
              `B≥${calibration.meta.cutoffs.B} C≥${calibration.meta.cutoffs.C} ` +
              `(n=${calibration.meta.sample})`
            : ` — ${calibration.meta.reason}`));
      }

      // Step 5b: Persist
      const accepted = await this.persistResults(calibratedResults, runId, calibration.meta);

      const elapsed = ((Date.now() - started) / 1000).toFixed(1);
      this.lastRunId = runId;
      this.lastRunAt = Date.now();

      // Summary
      const tiers = { S: 0, A: 0, B: 0, C: 0 };
      accepted.forEach(r => { if (tiers[r.tier] !== undefined) tiers[r.tier]++; });
      console.log(`[Orchestrator] ── Scan complete in ${elapsed}s ──`);
      console.log(`[Orchestrator]    S:${tiers.S} A:${tiers.A} B:${tiers.B} C:${tiers.C} | accepted:${accepted.length}/${eligible.length}`);

      return { runId, elapsed, accepted: accepted.length, eligible: eligible.length, tiers };

    } catch (e) {
      console.error('[Orchestrator] Scan failed:', e.message);
      throw e;
    } finally {
      this.isRunning = false;
    }
  }

  // ── Scheduler ──────────────────────────────────────────────────────────────

  /** Restore freshness markers after a Render spin-down / restart. */
  async restoreLastRun() {
    if (!this.redis?.isReady) return null;
    try {
      const raw = await this.redis.get(REDIS_KEYS.scanLatest);
      if (!raw) return null;
      const meta = JSON.parse(raw);
      if (meta?.runId) this.lastRunId = meta.runId;
      if (meta?.completedAt) this.lastRunAt = meta.completedAt;
      return meta;
    } catch (e) {
      console.warn('[Scheduler] Could not restore last run:', e.message);
      return null;
    }
  }

  _triggerScan(opts, label) {
    if (this.isRunning) return;
    // Avoid hammering Yahoo every scheduler tick after a failure.
    if (Date.now() - this._lastAttemptAt < 10 * 60 * 1000) return;
    this._lastAttemptAt = Date.now();
    console.log(`[Scheduler] ${label} triggered`);
    this.runScan(opts).catch(e => console.error(`[Scheduler] ${label} error:`, e.message));
  }

  /**
   * Run a full scan only when the last one is older than maxAgeMs.
   * Used on startup so a deploy/wake-up cannot serve a months-old DB run.
   */
  async ensureFresh(opts = {}) {
    const maxAgeMs = parseInt(opts.maxAgeMs || process.env.RANKINGS_MAX_AGE_MS || String(2 * 3600 * 1000), 10);
    await this.restoreLastRun();
    const age = this.lastRunAt ? Date.now() - this.lastRunAt : Infinity;
    if (age < maxAgeMs) {
      return { skipped: true, lastRunAt: this.lastRunAt, ageMs: age };
    }
    if (this.isRunning) return { skipped: true, reason: 'already_running' };
    if (Date.now() - this._lastAttemptAt < 10 * 60 * 1000) {
      return { skipped: true, reason: 'recent_attempt', lastRunAt: this.lastRunAt };
    }
    return this.runScan(opts.dryRun ? { dryRun: true } : {});
  }

  /**
   * Scheduler:
   *  - full EOD scan at/after 16:30 IST, with all-day catch-up if today is missing
   *  - full morning catch-up if the overnight process missed a run
   *  - 4H intraday refresh of the full universe during market hours
   *  - freshness restore from Redis so restarts do not reset the clock
   */
  startScheduler() {
    console.log('[Orchestrator] Scheduler started');
    this.restoreLastRun().catch(() => {});

    this.schedulerRef = setInterval(async () => {
      const nowIST  = new Date(Date.now() + IST_OFFSET_MS);
      const timeMin = nowIST.getUTCHours() * 60 + nowIST.getUTCMinutes();
      const today   = nowIST.toISOString().slice(0, 10);
      const isWeekday = nowIST.getUTCDay() >= 1 && nowIST.getUTCDay() <= 5;
      if (!isWeekday) return;

      const EOD_TIME     = 16 * 60 + 30;
      const MARKET_OPEN  = 9  * 60 + 15;
      const MARKET_CLOSE = 15 * 60 + 30;

      const inMarketHours = timeMin >= MARKET_OPEN && timeMin < MARKET_CLOSE;
      const lastRunIst = this.lastRunAt
        ? new Date(this.lastRunAt + IST_OFFSET_MS)
        : null;
      const lastDate = lastRunIst ? lastRunIst.toISOString().slice(0, 10) : null;
      const lastRunMin = lastRunIst
        ? lastRunIst.getUTCHours() * 60 + lastRunIst.getUTCMinutes()
        : -1;
      const ranAfterEodToday = lastDate === today && lastRunMin >= EOD_TIME;

      // EOD + catch-up: require a run after the close, not merely any run
      // today. Otherwise a morning catch-up would suppress the EOD snapshot.
      if (timeMin >= EOD_TIME && !ranAfterEodToday) {
        this._triggerScan({}, 'EOD/catch-up full scan');
        return;
      }

      // Morning catch-up: Render free tier may have slept through EOD.
      if (inMarketHours && lastDate !== today) {
        this._triggerScan({}, 'Morning catch-up full scan');
        return;
      }

      // Intraday 4H refresh: full universe, because a partial scan would
      // replace the whole latest snapshot with an incomplete universe.
      if (inMarketHours && this.lastRunAt) {
        const msSinceLast = Date.now() - this.lastRunAt;
        if (msSinceLast >= 4 * 3600 * 1000) {
          this._triggerScan({}, 'Intraday 4H refresh');
        }
      }
    }, 60 * 1000);
  }

  stopScheduler() {
    if (this.schedulerRef) {
      clearInterval(this.schedulerRef);
      this.schedulerRef = null;
      console.log('[Orchestrator] Scheduler stopped');
    }
  }

  // ── Query helpers (used by API routes in Phase 7) ─────────────────────────

  async getTopRankings(opts = {}) {
    const { category, tier, limit = 50, minScore = 0 } = opts;

    if (!this.redis?.isReady) return [];

    try {
      // WAIT rows are stocks the latest scan rejected, kept in the rejects
      // hash rather than a sorted set. Return them with the same row shape so
      // the UI can show why each one is not actionable.
      if (tier === 'WAIT' || tier === 'REJECT') {
        const rows = await this.getRejects({ category, limit: 1000 });
        return rows
          .filter(r => r.consensusScore == null || r.consensusScore >= minScore)
          .slice(0, Math.max(0, limit))
          .map(r => ({
            ...r,
            tier: r.tier || 'REJECT',
            rejected: true,
            signal: 'WAIT',
            signalWhy: r.signalWhy || `WAIT: ${r.rejectReason || 'not_evaluated'}`,
          }));
      }

      const key = category ? REDIS_KEYS.rankCategory(category)
                : tier     ? REDIS_KEYS.rankTier(tier)
                :            REDIS_KEYS.rankAll;

      // ZRANGE ... REV: highest scores first (node-redis ZRANGEBYSCORE
      // ignores REV, which silently returned the lowest scores instead).
      const members = await this.redis.zRangeWithScores(key, 0, Math.max(0, limit - 1), {
        REV: true,
      });

      const results = await Promise.all(
        members.filter(({ score }) => score >= minScore).map(async ({ value: ticker }) => {
          const raw = await this.redis.get(REDIS_KEYS.stockRecord(ticker));
          if (!raw) return null; // sorted-set member outlived its full record
          try { return JSON.parse(raw); } catch { return null; }
        })
      );

      return results.filter(Boolean);
    } catch (e) {
      console.warn('[Query] getTopRankings failed:', e.message);
      return [];
    }
  }

  async getStockConsensus(ticker) {
    if (!this.redis?.isReady) return null;
    try {
      const raw = await this.redis.get(REDIS_KEYS.stockRecord(ticker));
      if (raw) return JSON.parse(raw);
      const rejected = await this.redis.get(REDIS_KEYS.stockReject(ticker));
      return rejected ? JSON.parse(rejected) : null;
    } catch (e) { return null; }
  }

  async getRejects(opts = {}) {
    const { category = null, limit = 100 } = opts;
    if (!this.redis?.isReady) return [];
    try {
      const all = await this.redis.hGetAll(REDIS_KEYS.rejects);
      const rows = Object.values(all)
        .map(raw => { try { return JSON.parse(raw); } catch { return null; } })
        .filter(Boolean)
        .filter(r => !category || r.category === category);

      rows.sort((a, b) => {
        const sa = a.consensusScore == null ? -1 : a.consensusScore;
        const sb = b.consensusScore == null ? -1 : b.consensusScore;
        return sb - sa;
      });
      return rows.slice(0, Math.max(0, limit));
    } catch (e) {
      console.warn('[Query] getRejects failed:', e.message);
      return [];
    }
  }

  async getStatus() {
    let lastRun = null;
    if (this.redis?.isReady) {
      try {
        const raw = await this.redis.get(REDIS_KEYS.scanLatest);
        lastRun = raw ? JSON.parse(raw) : null;
      } catch (e) { /* non-fatal */ }
    }
    return {
      isRunning:  this.isRunning,
      lastRunId:  this.lastRunId || lastRun?.runId || null,
      lastRunAt:  this.lastRunAt || lastRun?.completedAt || null,
      lastRun,
      scheduled:  !!this.schedulerRef,
    };
  }
}

module.exports = RankingOrchestrator;
