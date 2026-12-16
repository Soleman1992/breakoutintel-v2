/**
 * MarketDataService — FREE real-time NSE/BSE data
 * Sources: Yahoo Finance (^NSEI, ^INDIAVIX etc.) + NSE India public API
 * No API keys required. Latency ~15 seconds.
 */

const axios = require('axios');
const nseSession = require('./nseSession');
const BarStore = require('./barStore');

const YAHOO_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
  'Accept': 'application/json',
};

// NSE headers/session now via shared nseSession module (UA rotation + exponential backoff)

const INDEX_SYMBOLS = {
  NIFTY50:    '^NSEI',
  BANKNIFTY:  '^NSEBANK',
  MIDCAP150:  '^NSEMDCP50',
  SMALLCAP:   '^CRSLDX',     // Nifty500 — ^NSESML was delisted from Yahoo
  SENSEX:     '^BSESN',
  INDIAVIX:   '^INDIAVIX',
  NIFTYIT:    '^CNXIT',
  NIFTYPHARMA:'^CNXPHARMA',
  NIFTYFMCG:  '^CNXFMCG',
  NIFTYAUTO:  '^CNXAUTO',
  NIFTYMETAL: '^CNXMETAL',
  NIFTYREALTY:'^CNXREALTY',
  NIFTYBANK:  '^NSEBANK',    // Bank Nifty. ^CNXPSUBANK is PSU Bank — wrong instrument
};

// Exact names of the instruments Yahoo actually returns. Do not label a
// Midcap-50 proxy as "Midcap 150" or the Nifty-500 proxy as "Smallcap".
const INDEX_LABELS = {
  NIFTY50:     'NIFTY 50',
  BANKNIFTY:   'BANK NIFTY',
  MIDCAP150:   'NIFTY MIDCAP 50',
  SMALLCAP:    'NIFTY 500',
  SENSEX:      'SENSEX',
  INDIAVIX:    'INDIA VIX',
  NIFTYIT:     'NIFTY IT',
  NIFTYPHARMA: 'NIFTY PHARMA',
  NIFTYFMCG:   'NIFTY FMCG',
  NIFTYAUTO:   'NIFTY AUTO',
  NIFTYMETAL:  'NIFTY METAL',
  NIFTYREALTY: 'NIFTY REALTY',
  NIFTYBANK:   'BANK NIFTY',
};

class MarketDataService {
  constructor(redisClient, db = null) {
    this.redis = redisClient;
    this.cacheTTL = parseInt(process.env.YAHOO_FINANCE_CACHE_TTL || '15');
    // DB-first daily bars (symbol_bars). Null when no database is configured —
    // all callers fall back to the live Yahoo path.
    this.barStore = db ? new BarStore(db) : null;
    // NSE session now managed by shared nseSession singleton (nseSession.js)
  }

  async _safeRedisGet(key) {
    try {
      if (!this.redis || !this.redis.isReady) return null;
      return await this.redis.get(key);
    } catch (e) { return null; }
  }

  async _safeRedisSet(key, ttl, value) {
    try {
      if (!this.redis || !this.redis.isReady) return;
      await this.redis.setEx(key, ttl, value);
    } catch (e) {}
  }

  // _initNSESession removed — session managed by nseSession.js singleton

  async fetchYahooQuote(symbol) {
    const cacheKey = `quote:${symbol}`;
    const cached = await this._safeRedisGet(cacheKey);
    if (cached) return JSON.parse(cached);

    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d`;
      const resp = await axios.get(url, { headers: YAHOO_HEADERS, timeout: 8000 });
      const result = resp.data?.chart?.result?.[0];
      if (!result) throw new Error('No data');

      const meta = result.meta;
      const prev = meta.previousClose || meta.chartPreviousClose || meta.regularMarketPrice;
      const price = meta.regularMarketPrice || prev;
      const closes = result.indicators?.quote?.[0]?.close || [];

      const quote = {
        symbol,
        name: meta.shortName || symbol,
        price,
        previousClose: prev,
        change: price - prev,
        changePct: ((price - prev) / prev) * 100,
        open: meta.regularMarketOpen || prev,
        dayHigh: meta.regularMarketDayHigh || price,
        dayLow: meta.regularMarketDayLow || price,
        volume: meta.regularMarketVolume || 0,
        fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh || price,
        fiftyTwoWeekLow: meta.fiftyTwoWeekLow || price,
        marketState: meta.marketState || 'UNKNOWN',
        chartData: closes.filter(c => c != null),
        fetchedAt: Date.now(),
        ok: true,
      };

      await this._safeRedisSet(cacheKey, this.cacheTTL, JSON.stringify(quote));
      return quote;
    } catch (e) {
      if (!e.message.includes('404') && !e.message.includes('403')) {
        console.warn(`[Yahoo] ${symbol}:`, e.message);
      }
      return { symbol, ok: false, error: e.message, price: 0, changePct: 0, chartData: [] };
    }
  }

  async fetchMultiple(symbolKeys) {
    const results = {};
    const promises = symbolKeys.map(async (key) => {
      const yahoo = INDEX_SYMBOLS[key] || key;
      const quote = await this.fetchYahooQuote(yahoo);
      results[key] = {
        ...quote,
        requestedKey: key,
        indexSymbol:  yahoo,
        indexLabel:   INDEX_LABELS[key] || key,
      };
    });
    await Promise.allSettled(promises);
    return results;
  }

  async getIndices() {
    return this.fetchMultiple(['NIFTY50','BANKNIFTY','MIDCAP150','SMALLCAP','SENSEX','INDIAVIX']);
  }

  async getSectorPerformance() {
    const data = await this.fetchMultiple(['NIFTYIT','NIFTYPHARMA','NIFTYFMCG','NIFTYAUTO','NIFTYMETAL','NIFTYREALTY','NIFTYBANK']);
    return Object.entries(data).map(([k, v]) => ({
      name: k.replace('NIFTY',''),
      changePct: v?.changePct || 0,
      price: v?.price || 0,
      ok: v?.ok || false,
    }));
  }

  async getNSEMarketStatus() {
    const cacheKey = 'market:status:v2';
    const cached = await this._safeRedisGet(cacheKey);
    if (cached) return JSON.parse(cached);

    // NSE's marketStatus endpoint blocks datacenter IPs. Use Yahoo's ^NSEI
    // marketState first (same source as the indices), then fall back to a
    // deterministic IST schedule so the UI never shows UNKNOWN for hours.
    try {
      const quotes = await this.fetchMultiple(['NIFTY50']);
      const raw    = quotes?.NIFTY50?.marketState;
      if (raw && raw !== 'UNKNOWN') {
        const map = {
          REGULAR:   'OPEN',
          PRE:       'PRE_OPEN',
          PREPRE:    'PRE_OPEN',
          POST:      'CLOSED',
          POSTPOST:  'CLOSED',
          CLOSED:    'CLOSED',
        };
        const result = {
          marketState: map[raw] || raw,
          rawState:    raw,
          source:      'Yahoo Finance',
          fetchedAt:   Date.now(),
        };
        await this._safeRedisSet(cacheKey, 30, JSON.stringify(result));
        return result;
      }
    } catch (e) { /* fall through to schedule */ }

    const nowIST = new Date(Date.now() + 5.5 * 3600 * 1000);
    const day    = nowIST.getUTCDay();
    const mins   = nowIST.getUTCHours() * 60 + nowIST.getUTCMinutes();
    const isOpen = day >= 1 && day <= 5 && mins >= (9 * 60 + 15) && mins < (15 * 60 + 30);
    const result = {
      marketState: isOpen ? 'OPEN' : 'CLOSED',
      source:      'IST schedule (weekdays 09:15-15:30; holidays not applied)',
      fetchedAt:   Date.now(),
    };
    await this._safeRedisSet(cacheKey, 30, JSON.stringify(result));
    return result;
  }

  // Market breadth — advances vs declines across the market.
  //
  // SOURCE: the scanner's own universe (~1000 NSE/BSE stocks priced via Yahoo
  // Finance), NOT NSE's advance/decline API.
  //
  // WHY: NSE's `equity-stockIndices` endpoint blocks datacenter IPs. From Render
  // it hangs for 10 seconds and returns a 403/timeout on every call — which took
  // the top-bar A/D (blanked to "— / —"), Market Health (stuck at
  // dataComplete:false), and Market Sentiment (Unavailable) down with it, because
  // all three read this one method. NSE's block is on the IP, not the headers, so
  // no user-agent/cookie trick defeats it; the fix is to stop depending on NSE.
  //
  // The scanner already computes this exact breadth from Yahoo and serves it fine
  // at /market/internals. This method now reads the same source, so the whole app
  // has one breadth figure and it is always available. It is a broad-universe
  // proxy, not NSE's official NIFTY-500 tally — directionally the same, count
  // slightly different — and it works every time, which the official number did
  // not. NSE-exclusive figures (FII/DII, corporate announcements) are unaffected
  // and stay on NSE elsewhere.
  //
  // `this.scanner` is injected in index.js after both services exist.
  async getAdvanceDecline() {
    // On a cold process the scanner has not loaded its Redis cache yet. Kick
    // its non-blocking entry point so breadth fills in without waiting for a
    // separate page visit; runScan returns immediately with stale/empty data.
    if (this.scanner && !this.scanner.lastMeta?.breadth) {
      try { await this.scanner.runScan(); } catch (_) { /* non-fatal */ }
    }

    const meta = this.scanner?.lastMeta || {};
    const b    = meta.breadth;

    // Preferred: true breadth across every priced stock from the full scan.
    // This is what the scanner now records before applying its signal filters.
    if (b && b.total) {
      return {
        ok:          true,
        advances:    b.advances,
        declines:    b.declines,
        unchanged:   b.unchanged,
        total:       b.total,
        coveragePct: b.coveragePct,
        stocksScanned: meta.totalScanned,
        source:      'Yahoo Finance · full scanner universe',
        fetchedAt:   meta.lastScanAt ? Date.parse(meta.lastScanAt) : Date.now(),
      };
    }

    // Legacy fallback for an old cached meta payload: breadth over signal
    // matches only. Clearly flagged as partial so the UI can label it.
    const results = this.scanner?.lastResults || [];
    if (!results.length) {
      return {
        ok: false, advances: null, declines: null, unchanged: null,
        fetchedAt: Date.now(),
        error: 'Market breadth warming up — scanner has not completed its first pass',
      };
    }

    let adv = 0, dec = 0, unch = 0;
    for (const r of results) {
      if      (r.chg >  0.05) adv++;
      else if (r.chg < -0.05) dec++;
      else                    unch++;
    }

    return {
      ok:        true,
      advances:  adv,
      declines:  dec,
      unchanged: unch,
      total:     results.length,
      partial:   true,
      source:    'Yahoo Finance · signal matches only (partial)',
      fetchedAt: meta.lastScanAt ? Date.parse(meta.lastScanAt) : Date.now(),
    };
  }

  // ── MARKET HEALTH SCORE ───────────────────────────────────────────────────
  // Deterministic, rule-based scoring. No randomness. No AI.
  //
  // Component weights (total = 100 pts):
  //   Nifty50 changePct      — 30 pts  (primary trend signal)
  //   BankNifty changePct    — 15 pts  (financial sector breadth)
  //   Midcap150 changePct    — 15 pts  (risk appetite / breadth)
  //   India VIX direction    — 20 pts  (fear gauge — inverse)
  //   Advance/Decline ratio  — 20 pts  (market breadth)
  //
  // Scoring per component:
  //   Index changePct:
  //     >= +1.5%  → full pts
  //     >= +0.5%  → 75%
  //     >= 0%     → 50%
  //     >= -0.5%  → 25%
  //     <  -0.5%  → 0
  //   VIX (inverse — lower VIX = healthier):
  //     changePct <= -1%  → full pts (VIX falling = bullish)
  //     changePct <= 0%   → 75%
  //     changePct <= +1%  → 50%
  //     changePct <= +3%  → 25%
  //     >  +3%            → 0
  //   A/D ratio (advances / (advances + declines)):
  //     >= 0.70  → full pts
  //     >= 0.55  → 75%
  //     >= 0.45  → 50%
  //     >= 0.30  → 25%
  //     <  0.30  → 0
  //
  // Label thresholds:
  //   >= 75  → STRONGLY BULLISH
  //   >= 60  → BULLISH
  //   >= 45  → NEUTRAL
  //   >= 30  → BEARISH
  //   <  30  → STRONGLY BEARISH
  async getMarketHealth() {
    const cacheKey = 'market:health';
    const cached = await this._safeRedisGet(cacheKey);
    if (cached) return JSON.parse(cached);

    // Fetch all inputs in parallel
    const [indicesResult, advDecResult] = await Promise.allSettled([
      this.fetchMultiple(['NIFTY50', 'BANKNIFTY', 'MIDCAP150', 'INDIAVIX']),
      this.getAdvanceDecline(),
    ]);

    const indices = indicesResult.status === 'fulfilled' ? indicesResult.value : {};
    const advDec  = advDecResult.status  === 'fulfilled' ? advDecResult.value  : { ok: false };

    // ── Helper: score a single component ──────────────────────────────────
    function scoreIndex(changePct, maxPts) {
      if (changePct == null) return { pts: maxPts * 0.5, available: false }; // neutral if data missing
      if (changePct >= 1.5)  return { pts: maxPts * 1.00, available: true };
      if (changePct >= 0.5)  return { pts: maxPts * 0.75, available: true };
      if (changePct >= 0.0)  return { pts: maxPts * 0.50, available: true };
      if (changePct >= -0.5) return { pts: maxPts * 0.25, available: true };
      return                        { pts: 0,              available: true };
    }

    function scoreVIX(changePct, maxPts) {
      if (changePct == null) return { pts: maxPts * 0.5, available: false };
      if (changePct <= -1.0) return { pts: maxPts * 1.00, available: true };
      if (changePct <=  0.0) return { pts: maxPts * 0.75, available: true };
      if (changePct <=  1.0) return { pts: maxPts * 0.50, available: true };
      if (changePct <=  3.0) return { pts: maxPts * 0.25, available: true };
      return                        { pts: 0,              available: true };
    }

    function scoreAdvDec(advances, declines, maxPts) {
      if (advances == null || declines == null) return { pts: maxPts * 0.5, available: false };
      const total = advances + declines;
      if (total === 0) return { pts: maxPts * 0.5, available: false };
      const ratio = advances / total;
      if (ratio >= 0.70) return { pts: maxPts * 1.00, available: true };
      if (ratio >= 0.55) return { pts: maxPts * 0.75, available: true };
      if (ratio >= 0.45) return { pts: maxPts * 0.50, available: true };
      if (ratio >= 0.30) return { pts: maxPts * 0.25, available: true };
      return                    { pts: 0,              available: true };
    }

    // ── Score each component ───────────────────────────────────────────────
    const n50   = indices['NIFTY50'];
    const bnk   = indices['BANKNIFTY'];
    const mid   = indices['MIDCAP150'];
    const vix   = indices['INDIAVIX'];

    const c_n50  = scoreIndex(n50?.ok  ? n50.changePct  : null, 30);
    const c_bnk  = scoreIndex(bnk?.ok  ? bnk.changePct  : null, 15);
    const c_mid  = scoreIndex(mid?.ok  ? mid.changePct  : null, 15);
    const c_vix  = scoreVIX  (vix?.ok  ? vix.changePct  : null, 20);
    const c_ad   = scoreAdvDec(
      advDec.ok ? advDec.advances : null,
      advDec.ok ? advDec.declines : null,
      20
    );

    const rawScore = c_n50.pts + c_bnk.pts + c_mid.pts + c_vix.pts + c_ad.pts;
    const score    = Math.round(rawScore);

    // ── Label ──────────────────────────────────────────────────────────────
    let label;
    if      (score >= 75) label = 'STRONGLY BULLISH';
    else if (score >= 60) label = 'BULLISH';
    else if (score >= 45) label = 'NEUTRAL';
    else if (score >= 30) label = 'BEARISH';
    else                  label = 'STRONGLY BEARISH';

    // ── dataComplete: true only when all 5 components have live data ───────
    const dataComplete = c_n50.available && c_bnk.available && c_mid.available &&
                         c_vix.available && c_ad.available;

    const result = {
      ok: true,
      score,
      label,
      dataComplete,
      breakdown: {
        nifty50:    { changePct: n50?.ok ? Math.round(n50.changePct * 100) / 100 : null, pts: Math.round(c_n50.pts), maxPts: 30, available: c_n50.available },
        bankNifty:  { changePct: bnk?.ok ? Math.round(bnk.changePct * 100) / 100 : null, pts: Math.round(c_bnk.pts), maxPts: 15, available: c_bnk.available },
        midcap:     { changePct: mid?.ok ? Math.round(mid.changePct * 100) / 100 : null, pts: Math.round(c_mid.pts), maxPts: 15, available: c_mid.available },
        vix:        { changePct: vix?.ok ? Math.round(vix.changePct * 100) / 100 : null, pts: Math.round(c_vix.pts), maxPts: 20, available: c_vix.available },
        advDec:     { advances: advDec.ok ? advDec.advances : null, declines: advDec.ok ? advDec.declines : null, pts: Math.round(c_ad.pts), maxPts: 20, available: c_ad.available },
      },
      fetchedAt: Date.now(),
    };

    // Cache for 15s (matches dashboard refresh cadence)
    await this._safeRedisSet(cacheKey, 15, JSON.stringify(result));
    return result;
  }

  async get52WeekHighs() {
    const cacheKey = 'nse:52wk';
    const cached = await this._safeRedisGet(cacheKey);
    if (cached) return JSON.parse(cached);
    try {
      const resp = await axios.get('https://www.nseindia.com/api/live-analysis-52Week?index=52weekhigh', {
        headers: nseSession.headers(),
        timeout: 15000,
      });
      const data = resp.data?.data || [];
      await this._safeRedisSet(cacheKey, 60, JSON.stringify(data));
      return data;
    } catch (e) { return []; }
  }

  async getDashboardSnapshot() {
    const [indices, advDec, marketStatus, sectors] = await Promise.allSettled([
      this.getIndices(),
      this.getAdvanceDecline(),
      this.getNSEMarketStatus(),
      this.getSectorPerformance(),
    ]);
    return {
      indices:      indices.status === 'fulfilled' ? indices.value : {},
      advDec:       advDec.status === 'fulfilled' ? advDec.value : {},
      marketStatus: marketStatus.status === 'fulfilled' ? marketStatus.value : {},
      sectors:      sectors.status === 'fulfilled' ? sectors.value : [],
      snapshotAt:   Date.now(),
    };
  }
  // ── MTF OHLCV ─────────────────────────────────────────────────────────────
  // Multi-timeframe OHLCV fetchers for the consensus engine.
  // Bar format: { t (unix ms), o, h, l, c, v }
  //
  // Cache TTLs (tiered by bar duration):
  //   Weekly  → 7 days   (recompute on weekly close only)
  //   Daily   → 24 hours (recompute EOD)
  //   4H      → 4 hours  (recompute every 4H bar close)
  //
  // 4H bars are synthesised from 60m Yahoo data, aggregated day-aware
  // using IST boundaries (UTC+5:30) so bars never span overnight gaps.

  _toNSESymbol(ticker) {
    if (ticker.includes('.') || ticker.startsWith('^')) return ticker;
    return `${ticker}.NS`;
  }

  async _fetchYahooOHLCV(symbol, interval, range) {
    const cacheKey = `ohlcv:${symbol}:${interval}`;
    const cached   = await this._safeRedisGet(cacheKey);
    if (cached) return JSON.parse(cached);

    try {
      const url  = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`;
      const resp = await axios.get(url, { headers: YAHOO_HEADERS, timeout: 12000 });
      const result = resp.data?.chart?.result?.[0];
      if (!result) throw new Error('No chart data');

      const timestamps = result.timestamp || [];
      const q    = result.indicators?.quote?.[0] || {};
      const bars = [];

      for (let i = 0; i < timestamps.length; i++) {
        if (q.close?.[i] == null) continue;
        bars.push({
          t: timestamps[i] * 1000,
          o: q.open?.[i]   ?? q.close[i],
          h: q.high?.[i]   ?? q.close[i],
          l: q.low?.[i]    ?? q.close[i],
          c: q.close[i],
          v: q.volume?.[i] || 0,
        });
      }

      const ttl = interval === '1wk' ? 7 * 24 * 3600
                : interval === '1d'  ?      24 * 3600
                :                           4  * 3600;

      await this._safeRedisSet(cacheKey, ttl, JSON.stringify(bars));
      return bars;
    } catch (e) {
      console.warn(`[OHLCV] ${symbol} ${interval}:`, e.message);
      return [];
    }
  }

  _aggregate4H(hourlyBars) {
    if (!hourlyBars.length) return [];

    const byDate = {};
    for (const bar of hourlyBars) {
      const istDate = new Date(bar.t + 19800000).toISOString().slice(0, 10);
      if (!byDate[istDate]) byDate[istDate] = [];
      byDate[istDate].push(bar);
    }

    const result = [];
    for (const dateKey of Object.keys(byDate).sort()) {
      const dayBars = byDate[dateKey];
      for (let i = 0; i < dayBars.length; i += 4) {
        const chunk = dayBars.slice(i, i + 4);
        result.push({
          t: chunk[0].t,
          o: chunk[0].o,
          h: Math.max(...chunk.map(b => b.h)),
          l: Math.min(...chunk.map(b => b.l)),
          c: chunk[chunk.length - 1].c,
          v: chunk.reduce((sum, b) => sum + b.v, 0),
        });
      }
    }
    return result;
  }

  async fetchDailyOHLCV(ticker) {
    const symbol = this._toNSESymbol(ticker);

    // DB-first: serve symbol_bars when it has enough history and is fresh
    // (within BAR_STORE_MAX_AGE_DAYS). Otherwise fall through to Yahoo — stale
    // data is worse than a fetch, and a Yahoo miss still returns [] honestly.
    if (this.barStore && this.barStore.isEnabled() && !symbol.startsWith('^')) {
      const bare = symbol.replace(/\.NS$/i, '');
      const bars = await this.barStore.getDaily(bare, 260);
      if (bars && bars.length >= 200) {
        const latest = bars[bars.length - 1].t;
        if (Date.now() - latest <= this.barStore.maxAgeMs()) return bars;
      }
    }

    return this._fetchYahooOHLCV(symbol, '1d', '1y');
  }

  async fetchWeeklyOHLCV(ticker) {
    return this._fetchYahooOHLCV(this._toNSESymbol(ticker), '1wk', '2y');
  }

  async fetchFourHourOHLCV(ticker) {
    const symbol   = this._toNSESymbol(ticker);
    const cacheKey = `ohlcv:${symbol}:4h`;
    const cached   = await this._safeRedisGet(cacheKey);
    if (cached) return JSON.parse(cached);

    const hourly = await this._fetchYahooOHLCV(symbol, '60m', '60d');
    const bars   = this._aggregate4H(hourly);

    await this._safeRedisSet(cacheKey, 4 * 3600, JSON.stringify(bars));
    return bars;
  }

  async fetchMTFOHLCV(ticker) {
    const [W, D, H4] = await Promise.allSettled([
      this.fetchWeeklyOHLCV(ticker),
      this.fetchDailyOHLCV(ticker),
      this.fetchFourHourOHLCV(ticker),
    ]);
    return {
      ticker,
      W:  W.status  === 'fulfilled' ? W.value  : [],
      D:  D.status  === 'fulfilled' ? D.value  : [],
      H4: H4.status === 'fulfilled' ? H4.value : [],
      fetchedAt: Date.now(),
      ok: true,
    };
  }

}

module.exports = MarketDataService;
