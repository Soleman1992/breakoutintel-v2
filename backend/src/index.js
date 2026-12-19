require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const jobHealth = require('./services/jobHealth');

const app = express();
const server = http.createServer(app);

// ── PORT — Render sets this dynamically, MUST use process.env.PORT ────────────
const PORT = process.env.PORT || 4000;

// ── Optional services (app works without them) ────────────────────────────────
let redisClient = null;
let db = null;
let market = null;
let scanner = null;
let nseData = null;
let universeService = null;
let wss = null;
let portfolio = null;
let transactions = null;
let analytics = null;
let intelligence = null;
let newsIntelligence = null;
let rankingOrch  = null;
let validationEng = null;
let alertsEngine  = null;
let barSync = null;            // EOD OHLCV refresh (symbol_bars)
let fundamentals = null;       // Screener/Yahoo fundamentals cache service
let scannerDirectory = null;   // 29-scanner research directory
let observationService = null; // manual stock observation tracker
const runnerClaims = new Map(); // symbol -> expiry ms; claimed by external fetchers (GH runners)
const ghDispatchState = { enabled: false, dispatches: 0, lastDispatchAt: null, lastError: null, lastSkipReason: null, fresh: null, missing: null, total: null };
let holdingsAuthed = false;   // Holdings module auth gate (PR-0)
let brokerHoldings = null;    // Holdings Intelligence service (PR-1a)
let holdingsAnalytics = null; // Holdings allocation / risk / health (PR-1b)
let holdingsResearch  = null; // Holdings per-stock research — deterministic (PR-1c)
let holdingsAssistant = null; // Holdings Q&A — deterministic (PR-1c)

// ── Middleware ────────────────────────────────────────────────────────────────
// Render terminates TLS and forwards the client address in X-Forwarded-For.
// Without trust proxy the rate limiter keys every request to the proxy IP, so
// one client can exhaust the shared budget for everyone.
app.set('trust proxy', 1);

// ── CSP ───────────────────────────────────────────────────────────────────────
// Inline <style>/<script> blocks now live in public/styles.css and
// public/app.js, referenced relatively so GitHub Pages (repo root) and Render
// both resolve them. The remaining debt is inline event handlers and style="..."
// attributes (160+ generated across the dashboard), which is why 'unsafe-inline'
// stays in script-src/style-src for now. CSP_ENFORCE=true flips the header from
// report-only to enforcing; the other directives (object-src, base-uri,
// frame-ancestors, form-action) then actually block injected markup.
const CSP_ENFORCE = String(process.env.CSP_ENFORCE || '').toLowerCase() === 'true';

app.use(helmet({
  contentSecurityPolicy: {
    reportOnly: !CSP_ENFORCE,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdn.jsdelivr.net'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'wss:', 'https:'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(compression());

// Same-origin dashboard needs no CORS. The public GitHub Pages dashboard is
// cross-origin, so it is allowed by default; CORS_ORIGIN can add more origins
// (comma-separated). No other site is granted browser access.
const DEFAULT_CORS_ORIGINS = ['https://soleman1992.github.io'];
const corsOrigins = Array.from(new Set([
  ...DEFAULT_CORS_ORIGINS,
  ...(process.env.CORS_ORIGIN || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean),
]));
app.use(cors({
  origin(origin, callback) {
    if (!origin) return callback(null, true);                 // same-origin / curl
    if (corsOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  credentials: corsOrigins.length > 0,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));
app.use(express.json({ limit: '1mb' }));

const globalLimiter = rateLimit({ windowMs: 60000, max: 200, standardHeaders: true, legacyHeaders: false });
const aiLimiter     = rateLimit({ windowMs: 60000, max: 6,   standardHeaders: true, legacyHeaders: false });
app.use(globalLimiter);

// ── Static assets — never the repository ─────────────────────────────────────
// The dashboard is a single file at the repo root. The old
// express.static(REPO_ROOT) exposed backend source, schema.sql, migrations and
// repo listings. Only the dashboard and an explicit public/ folder are
// reachable now; every other path is a hard 404.
const INDEX_HTML = path.join(__dirname, '..', '..', 'index.html');
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
app.get('/', (req, res) => res.sendFile(INDEX_HTML));
app.get('/index.html', (req, res) => res.redirect(301, '/'));
app.get('/favicon.ico', (req, res) => res.status(204).end());
app.use('/public', express.static(PUBLIC_DIR, { dotfiles: 'deny', index: false }));
app.use('/assets', express.static(PUBLIC_DIR, { dotfiles: 'deny', index: false }));

// ── List query helper: pagination + search + sort for scanner/market arrays ──
// Query params supported on all list-returning endpoints:
//   ?search=<term>   case-insensitive match against sym/name/sector/industry/
//                     clientName/subject/stratName/strat
//   ?sort=<field>    sort by any field present on the result objects
//   ?order=asc|desc  sort direction (default: desc)
//   ?page=<n>        1-indexed page number (default: 1)
//   ?limit=<n>       items per page, 1-500 (default: 50)
function applyListParams(data, req) {
  let result = Array.isArray(data) ? [...data] : [];
  const totalUnfiltered = result.length;

  const q = (req.query.search || req.query.q || '').toString().trim().toLowerCase();
  if (q) {
    const searchFields = ['sym','name','sector','industry','clientName','subject','stratName','strat','category'];
    result = result.filter(item =>
      searchFields.some(k => item[k] != null && String(item[k]).toLowerCase().includes(q))
    );
  }

  const sortKey = req.query.sort;
  if (sortKey) {
    const order = (req.query.order || 'desc').toLowerCase() === 'asc' ? 1 : -1;
    result.sort((a, b) => {
      const av = a[sortKey], bv = b[sortKey];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'string' || typeof bv === 'string') {
        return order * String(av).localeCompare(String(bv));
      }
      return order * (av - bv);
    });
  }

  const filteredTotal = result.length;
  let page  = Math.max(parseInt(req.query.page) || 1, 1);
  let limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 500);
  const totalPages = Math.max(1, Math.ceil(filteredTotal / limit));
  if (page > totalPages) page = totalPages;
  const start = (page - 1) * limit;

  return {
    data: result.slice(start, start + limit),
    pagination: { page, limit, total: filteredTotal, totalPages, totalUnfiltered },
  };
}

// ── Cron authentication — timing-safe, shared by all /cron/* routes ──────────
function verifyCronRequest(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return { configured: false, ok: false };
  const header = req.get('authorization') || '';
  const provided = header.startsWith('Bearer ') ? header.slice(7)
                 : (req.get('x-cron-secret') || '');
  const providedBuf = Buffer.from(provided, 'utf8');
  const secretBuf   = Buffer.from(secret, 'utf8');
  const ok = providedBuf.length === secretBuf.length &&
             crypto.timingSafeEqual(providedBuf, secretBuf);
  return { configured: true, ok };
}

// ── Health Check — Render pings this to confirm deploy success ────────────────
// Feature flags are booleans only; no token, secret or chat id is exposed.
function featureFlags() {
  return {
    chargeModel: require('./services/charges').chargesEnabled(),
    signalOutcomes: require('./services/signalPerformance').enabled(),
    telegramDigest: require('./services/telegramNotifier').enabled(),
    riskTools: require('./services/riskSizing').enabled(),
    barSync: !!barSync,
  };
}

app.get('/health', (req, res) => {
  const redis = redisClient
    ? (redisClient.isReady ? 'connected' : 'disconnected')
    : 'not_configured';
  const database = db ? 'connected' : 'not_configured';
  const marketState = market ? 'ready' : 'initializing';
  const rankings = rankingOrch
    ? (rankingOrch.isRunning ? 'scanning' : 'ready')
    : 'initializing';

  // Real data ages — "ready" alone hid months-old snapshots before. These are
  // the in-process truth; consumers can alert on age without extra DB access.
  const rankingsAt = rankingOrch?.lastRunAt || null;
  const scannerAtRaw = scanner?.lastMeta?.lastScanAt || null;
  const scannerAt = scannerAtRaw ? Date.parse(scannerAtRaw) : null;
  const ageOf = (t) => (Number.isFinite(t) ? Date.now() - t : null);

  // A job that has never run is reported as "never", not as fresh.
  const jobSummary = jobHealth.summarize({
    ...(scanner ? { scanner: { lastAt: scannerAt, lastScanAt: scannerAtRaw } } : {}),
    ...(rankingOrch ? { rankings: { lastAt: rankingsAt } } : {}),
    ...(barSync ? { barSync: { lastAt: barSync.lastRunAt } } : {}),
  });
  const degraded = redis !== 'connected' || database !== 'connected' ||
                   marketState !== 'ready' || jobSummary.warnings.length > 0;

  // Always 200 so a degraded dependency does not make Render kill a service
  // that can still serve cached/REST data. The status field tells the truth.
  res.json({
    status: degraded ? 'degraded' : 'ok',
    service: 'breakoutintel-v2',
    version: '2.0.0',
    timestamp: new Date().toISOString(),
    port: PORT,
    redis,
    database,
    market: marketState,
    rankings,
    features: featureFlags(),
    warnings: jobSummary.warnings,
    jobs: jobSummary.jobs,
    dataAges: {
      rankingsLastRunAt: rankingsAt,
      rankingsAgeMs: ageOf(rankingsAt),
      scannerLastScanAt: scannerAtRaw,
      scannerAgeMs: ageOf(scannerAt),
      barSyncLastRunAt: barSync?.lastRunAt || null,
      barSyncAgeMs: ageOf(barSync?.lastRunAt || null),
    },
  });
});

// ── Job Status — one place to see whether background work is actually alive ───
// Unauthenticated like /rankings/status: timestamps/counts only, no secrets.
app.get('/jobs/status', async (req, res) => {
  try {
    const now = Date.now();
    const scannerAtRaw = scanner?.lastMeta?.lastScanAt || null;

    const jobs = {
      ...(scanner ? {
        scanner: {
          lastAt: scannerAtRaw ? Date.parse(scannerAtRaw) : null,
          lastScanAt: scannerAtRaw,
          running: !!scanner.isRunning,
          scanned: scanner.lastMeta?.totalScanned ?? null,
          matches: scanner.lastMeta?.totalMatches ?? null,
        },
      } : {}),
      ...(rankingOrch ? {
        rankings: {
          lastAt: rankingOrch.lastRunAt || null,
          running: !!rankingOrch.isRunning,
          runId: rankingOrch.lastRunId || null,
          scheduled: !!rankingOrch.schedulerRef,
        },
      } : {}),
      ...(barSync ? {
        barSync: {
          lastAt: barSync.lastRunAt || null,
          running: !!barSync.isRunning,
          lastRun: barSync.lastRun || null,
        },
      } : {}),
    };

    const summary = jobHealth.summarize(jobs, { now });

    let barsTable = null;
    if (market?.barStore) {
      try { barsTable = await market.barStore.freshness(); }
      catch (e) { barsTable = { ok: false, error: e.code || 'error' }; }
    }

    res.json({
      ok: true,
      data: {
        generatedAt: new Date(now).toISOString(),
        jobs: summary.jobs,
        warnings: summary.warnings,
        barsTable,
        features: featureFlags(),
      },
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Market Routes ─────────────────────────────────────────────────────────────
app.get('/market/snapshot', async (req, res) => {
  try {
    if (!market) return res.json({ ok: true, data: {}, message: 'Market service initializing — try again in 30s' });
    const data = await market.getDashboardSnapshot();
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/market/indices', async (req, res) => {
  try {
    if (!market) return res.json({ ok: true, data: {} });
    const data = await market.getIndices();
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/market/sectors', async (req, res) => {
  try {
    if (!market) return res.json({ ok: true, data: [] });
    const data = await market.getSectorPerformance();
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/market/adv-dec', async (req, res) => {
  try {
    if (!market) return res.json({ ok: true, data: {} });
    const data = await market.getAdvanceDecline();
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/market/quote/:symbol', async (req, res) => {
  try {
    if (!market) return res.status(503).json({ ok: false, error: 'Market service initializing' });
    const sym = req.params.symbol.toUpperCase();
    const nseSym = sym.endsWith('.NS') ? sym : `${sym}.NS`;
    const data = await market.fetchYahooQuote(nseSym);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner Routes ────────────────────────────────────────────────────────────
app.get('/scanner/results', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [], message: 'Scanner initializing' });
    await scanner.runScan();
    // Single source of truth: the scanner's own results/meta cache. The old
    // cache:scanner key was written by the 45s WebSocket loop and could disagree
    // with scanner:results:v5.
    const fullData = scanner.getResults();
    const { data, pagination } = applyListParams(fullData, req);
    res.json({ ok: true, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/scanner/rescan', async (req, res) => {
  try {
    if (!scanner) return res.status(503).json({ ok: false, error: 'Scanner not ready' });
    await scanner.invalidateCache();
    scanner.runScan().catch(e => console.warn('[Scanner] Manual rescan error:', e.message));
    res.json({
      ok: true,
      message: 'Rescan triggered — full scans currently take ~2-4 minutes; poll /scanner/results',
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});


// ── Scanner — strategy filter ─────────────────────────────────────────────────
app.get('/scanner/by-strategy', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [], message: 'Scanner initializing' });
    await scanner.runScan(); // ensures lastResults is populated (cached)
    const strategy = req.query.strategy || 'all';
    const fullData = scanner.getByStrategy(strategy);
    const { data, pagination } = applyListParams(fullData, req);
    res.json({ ok: true, data, strategy, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — volume alerts ───────────────────────────────────────────────────
app.get('/scanner/volume-alerts', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const fullData = scanner.getVolumeAlerts();
    const { data, pagination } = applyListParams(fullData, req);
    res.json({ ok: true, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — breakout alerts ─────────────────────────────────────────────────
app.get('/scanner/breakout-alerts', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const fullData = scanner.getBreakoutAlerts();
    const { data, pagination } = applyListParams(fullData, req);
    res.json({ ok: true, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — RS leaders ──────────────────────────────────────────────────────
app.get('/scanner/rs-leaders', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const fullData = scanner.getRSLeaders();
    const { data, pagination } = applyListParams(fullData, req);
    res.json({ ok: true, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — Sector Leaders ──────────────────────────────────────────────────
app.get('/scanner/sector-leaders', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const fullData = scanner.getSectorLeaders();
    const { data, pagination } = applyListParams(fullData, req);
    res.json({ ok: true, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — Industry Group Leaders ──────────────────────────────────────────
app.get('/scanner/industry-leaders', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const fullData = scanner.getIndustryLeaders();
    const { data, pagination } = applyListParams(fullData, req);
    res.json({ ok: true, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — Stats (universe before/after, scan duration, last scan time) ───
app.get('/scanner/stats', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: null, message: 'Scanner initializing' });
    await scanner.runScan();
    const meta = scanner.getMeta();
    res.json({ ok: true, data: meta });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — Bulk Deal Scanner (real NSE data) ───────────────────────────────
app.get('/scanner/bulk-deals', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const result = await scanner.getBulkDealScanner();
    if (!result.ok) return res.json(result);
    const { data, pagination } = applyListParams(result.data, req);
    res.json({ ...result, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — Block Deal Scanner (real NSE data) ──────────────────────────────
app.get('/scanner/block-deals', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const result = await scanner.getBlockDealScanner();
    if (!result.ok) return res.json(result);
    const { data, pagination } = applyListParams(result.data, req);
    res.json({ ...result, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — Delivery Volume Scanner (real NSE bhav copy delivery %) ────────
app.get('/scanner/delivery-volume', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const result = await scanner.getDeliveryVolumeScanner();
    if (!result.ok) return res.json(result);
    const { data, pagination } = applyListParams(result.data, req);
    res.json({ ...result, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Scanner — Institutional Accumulation (real NSE bulk deals + delivery %) ──
app.get('/scanner/institutional', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    await scanner.runScan();
    const result = await scanner.getInstitutionalAccumulationReal();
    if (!result.ok) return res.json(result);
    const { data, pagination } = applyListParams(result.data, req);
    res.json({ ...result, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Market — Internals (A/D, 52W H/L, Volume from Yahoo Finance scanner data) ──
// NSE API is blocked from cloud server IPs, so we derive these from the
// scanner's full-universe breadth counters (Yahoo Finance, ~1000 stocks).
// No extra API calls; scanner.lastMeta is Redis-cached.
// FII/DII is genuinely unavailable without a licensed data feed.
app.get('/market/internals', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: false, message: 'Scanner not ready', data: null });
    await scanner.runScan();

    const results = scanner.lastResults || [];
    const meta    = scanner.lastMeta   || {};
    const b       = meta.breadth;

    if (!b || !b.total) {
      return res.json({ ok: false, message: 'Scanner warming up — check back in ~2 minutes', data: null });
    }

    res.json({
      ok:   true,
      data: {
        advances:  b.advances,
        declines:  b.declines,
        unchanged: b.unchanged,
        newHigh:   b.newHigh ?? null,
        newLow:    b.newLow ?? null,
        totalVolume: b.totalVolume ?? null,
        fiiNet:       null,  // requires licensed data — not available on free tier
        diiNet:       null,
        stocksScanned: meta.totalScanned,
        breadthTotal:  b.total,
        coveragePct:   b.coveragePct,
        signalSample:  results.length,
        lastScanAt:    meta.lastScanAt || null,
      },
      source: 'Yahoo Finance · full scanner universe',
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Market — Corporate Announcements (real NSE data, filtered to universe) ───
app.get('/market/corporate-announcements', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: true, data: [] });
    // Note: getCorporateAnnouncementsForUniverse() fetches from NSE directly —
    // no runScan() needed here. The old runScan() call was triggering a full
    // 344-stock scan on every news page open, causing concurrent scan bursts.
    const result = await scanner.getCorporateAnnouncementsForUniverse();
    if (!result.ok) return res.json(result);
    const { data, pagination } = applyListParams(result.data, req);
    res.json({ ...result, data, ...pagination });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Market — Breadth Dashboard (real NSE advance/decline) ─────────────────────
app.get('/market/breadth', async (req, res) => {
  try {
    if (!scanner) return res.json({ ok: false, data: null, message: 'Scanner initializing' });
    await scanner.runScan();
    const result = await scanner.getMarketBreadthData();
    res.json(result);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Market — Health Score (deterministic rule-based, no randomness) ───────────
// Weights: Nifty50 30pts + BankNifty 15pts + Midcap 15pts + VIX 20pts + A/D 20pts
// Labels: >=75 STRONGLY BULLISH | >=60 BULLISH | >=45 NEUTRAL | >=30 BEARISH | <30 STRONGLY BEARISH
app.get('/market/health', async (req, res) => {
  try {
    if (!market) return res.json({ ok: false, score: null, label: 'Unavailable', dataComplete: false, message: 'Market service initializing' });
    const data = await market.getMarketHealth();
    res.json(data);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Portfolio auth — verified Holdings JWT only ──────────────────────────────
// Identity comes exclusively from a verified JWT (the same credential used by
// /holdings-intel). The legacy x-user-id header is deleted so no downstream
// handler can trust it, and a users row is provisioned for the authenticated
// Holdings user because positions.user_id has a foreign key to users(id).
const { verifyToken } = require('./auth/holdingsAuth');

async function requirePortfolioAuth(req, res, next) {
  delete req.headers['x-user-id'];

  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ ok: false, error: 'Authentication required' });
  }

  let claims;
  try {
    claims = verifyToken(token);
  } catch {
    return res.status(401).json({ ok: false, error: 'Invalid or expired token' });
  }

  if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });

  try {
    const { rows } = await db.query(
      'SELECT id, email, name, token_version FROM holdings_users WHERE id = $1',
      [claims.sub]
    );
    const hu = rows[0];
    if (!hu || hu.token_version !== claims.tv) {
      return res.status(401).json({ ok: false, error: 'Invalid or expired token' });
    }

    // Bridge into the portfolio users table. The password marker is not a
    // bcrypt hash, so this row can never authenticate on its own.
    await db.query(
      `INSERT INTO users (id, email, password, name)
            VALUES ($1, $2, 'x-auth-bridge-no-login', $3)
       ON CONFLICT (id) DO NOTHING`,
      [hu.id, hu.email, hu.name || hu.email.split('@')[0]]
    );

    req.userId = hu.id;
    return next();
  } catch (e) {
    if (e.code === '23505') {
      return res.status(409).json({ ok: false, error: 'Portfolio account conflict — contact support' });
    }
    console.error('[PortfolioAuth] error:', e.message);
    return res.status(503).json({ ok: false, error: 'Auth backend unavailable' });
  }
}

app.use('/portfolio', requirePortfolioAuth);

// ── Portfolio Routes — Phase 1 + Phase 2 ─────────────────────────────────────
// user_id always comes from the verified JWT (req.userId). No DB => 503.

// GET /portfolio/search?q=<term>
// Primary: in-memory search against UNIVERSE (346 stocks). Zero network calls.
// Fallback: if fewer than 3 results AND market service is ready, probe Yahoo
//           Finance to resolve the symbol so any NSE/BSE stock can be added.
// Returns: sym, nseSymbol, name, exchange, sector, industry, cap, capCategory
app.get('/portfolio/search', async (req, res) => {
  try {
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const q = (req.query.q || req.query.search || '').toString().trim();
    if (!q) return res.status(400).json({ ok: false, error: 'q parameter required' });

    const universeResults = portfolio.searchStocks(q).map(s => ({
      sym:         s.sym,
      nseSymbol:   s.nseSymbol,
      name:        s.name,
      exchange:    s.exchange,
      sector:      s.sector,
      industry:    s.industry,
      cap:         s.cap,
      capCategory: s.cap,
    }));

    // If we have good universe hits, return them immediately
    if (universeResults.length >= 3) {
      return res.json({ ok: true, data: universeResults, source: 'universe' });
    }

    // Fallback: try Yahoo Finance for the exact symbol (NSE first, then BSE)
    // This allows any listed NSE/BSE stock to be added, not just the 346 in universe
    if (market) {
      const base = q.replace(/\.(NS|BO)$/i, '').toUpperCase();
      const candidates = [`${base}.NS`, `${base}.BO`];
      const yahooHits = [];

      for (const sym of candidates) {
        try {
          const quote = await market.fetchYahooQuote(sym);
          if (quote && quote.ok && quote.price) {
            const exchange = sym.endsWith('.BO') ? 'BSE' : 'NSE';
            // Avoid duplicates already in universe results
            const alreadyIn = universeResults.some(r => r.nseSymbol === base);
            if (!alreadyIn) {
              yahooHits.push({
                sym:         sym,
                nseSymbol:   base,
                name:        quote.name || base,
                exchange,
                sector:      quote.sector   || null,
                industry:    quote.industry || null,
                cap:         null,
                capCategory: null,
                livePrice:   quote.price,
              });
            }
            break; // found on NSE, no need to try BSE
          }
        } catch (_) { /* ignore individual failures */ }
      }

      const combined = [...universeResults, ...yahooHits].slice(0, 10);
      return res.json({ ok: true, data: combined, source: combined.length > universeResults.length ? 'universe+yahoo' : 'universe' });
    }

    res.json({ ok: true, data: universeResults, source: 'universe' });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/positions          — plain DB (Phase 1 behaviour)
// GET /portfolio/positions?live=true — enriched with live prices (Phase 2)
app.get('/portfolio/positions', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const userId = req.userId;

    if (req.query.live === 'true') {
      const result = await portfolio.getEnrichedPositions(userId);
      return res.json({ ok: true, ...result });
    }

    const data = await portfolio.getPositions(userId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/summary — portfolio-level P&L summary with live prices
app.get('/portfolio/summary', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const userId = req.userId;
    const data = await portfolio.getPortfolioSummary(userId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/portfolio/positions', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const userId = req.userId;
    const data = await portfolio.addPosition(userId, req.body);
    res.status(201).json({ ok: true, data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.put('/portfolio/positions/:id', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const userId = req.userId;
    const data = await portfolio.updatePosition(userId, req.params.id, req.body);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete('/portfolio/positions/:id', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const userId = req.userId;
    const data = await portfolio.deletePosition(userId, req.params.id);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// ── Portfolio Routes — Phase 3 (Transactions Engine) ─────────────────────────

// POST /portfolio/buy — create new position or average into existing
app.post('/portfolio/buy', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!transactions) return res.status(503).json({ ok: false, error: 'Transaction service not ready' });
    const userId = req.userId;
    const data = await transactions.buy(userId, req.body);
    res.status(201).json({ ok: true, data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// POST /portfolio/sell — partial or full exit
app.post('/portfolio/sell', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!transactions) return res.status(503).json({ ok: false, error: 'Transaction service not ready' });
    const userId = req.userId;
    const data = await transactions.sell(userId, req.body);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// POST /portfolio/position-size — risk-based sizing calculator (Phase 3, opt-in)
// Pure arithmetic: capital, risk %, entry, stop. No data is written.
app.post('/portfolio/position-size', (req, res) => {
  try {
    const riskTools = require('./services/riskSizing');
    if (!riskTools.enabled()) {
      return res.json({
        ok: true,
        data: { enabled: false, message: 'Risk tools are disabled (set RISK_TOOLS_ENABLED=true to enable them).' },
      });
    }
    try {
      const data = riskTools.positionSize(req.body || {});
      res.json({ ok: true, data: { enabled: true, ...data } });
    } catch (e) {
      if (e.code === 'INVALID_INPUT') return res.status(400).json({ ok: false, error: e.message });
      throw e;
    }
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/trailing-stops — ATR trail suggestions for open positions.
// Read-only; the client must apply a suggestion via PUT /portfolio/positions/:id.
app.get('/portfolio/trailing-stops', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const userId = req.userId;
    const data = await portfolio.getTrailingStopSuggestions(userId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/history — full trade history (BUY/SELL/PARTIAL_SELL), newest first
app.get('/portfolio/history', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const userId = req.userId;
    const data = await portfolio.getTradeHistory(userId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/performance — realized P&L metrics (calculated live from DB)
app.get('/portfolio/performance', async (req, res) => {
  try {
    if (!db) return res.status(503).json({ ok: false, error: 'Database not configured' });
    if (!portfolio) return res.status(503).json({ ok: false, error: 'Portfolio service not ready' });
    const userId = req.userId;
    const data = await portfolio.getPerformance(userId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── Portfolio Routes — Phase 4 (Analytics) ───────────────────────────────────

const analyticsGuard = (res) => {
  if (!db)        return res.status(503).json({ ok: false, error: 'Database not configured' });
  if (!analytics) return res.status(503).json({ ok: false, error: 'Analytics service not ready' });
  return null;
};
const userGuard = (req) => req.userId || null;

// GET /portfolio/analytics/allocation
// ?live=true adds unrealized P&L to sector performance and top 10 holdings
app.get('/portfolio/analytics/allocation', async (req, res) => {
  try {
    if (analyticsGuard(res)) return;
    const userId = userGuard(req, res); if (!userId) return;
    const live = req.query.live === 'true';
    const data = await analytics.getAllocation(userId, live);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/analytics/risk
// HHI, concentration metrics, portfolio exposure
app.get('/portfolio/analytics/risk', async (req, res) => {
  try {
    if (analyticsGuard(res)) return;
    const userId = userGuard(req, res); if (!userId) return;
    const data = await analytics.getRisk(userId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/analytics/performance
// ?live=true adds top winners/losers and unrealized P&L
app.get('/portfolio/analytics/performance', async (req, res) => {
  try {
    if (analyticsGuard(res)) return;
    const userId = userGuard(req, res); if (!userId) return;
    const live = req.query.live === 'true';
    const data = await analytics.getPerformanceAnalytics(userId, live);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/analytics/timeline
// Monthly + weekly P&L, holding period analysis
app.get('/portfolio/analytics/timeline', async (req, res) => {
  try {
    if (analyticsGuard(res)) return;
    const userId = userGuard(req, res); if (!userId) return;
    const data = await analytics.getTimeline(userId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /portfolio/analytics/health
// Capital deployed, cash realized, win rate trend, profit factor trend
app.get('/portfolio/analytics/health', async (req, res) => {
  try {
    if (analyticsGuard(res)) return;
    const userId = userGuard(req, res); if (!userId) return;
    const data = await analytics.getHealth(userId);
    res.json({ ok: true, data });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── AI Analysis ───────────────────────────────────────────────────────────────
// Authenticated, explicitly enabled, and rate-limited: this endpoint spends
// real money per call. Disabled unless AI_ANALYZE_ENABLED === 'true'.
app.post('/ai/analyze', requirePortfolioAuth, aiLimiter, async (req, res) => {
  try {
    if (process.env.AI_ANALYZE_ENABLED !== 'true') {
      return res.status(404).json({ ok: false, error: 'Not found' });
    }
    const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
    if (!prompt) return res.status(400).json({ ok: false, error: 'prompt required' });
    if (prompt.length > 4000) {
      return res.status(413).json({ ok: false, error: 'prompt too long (max 4000 characters)' });
    }
    if (!process.env.ANTHROPIC_API_KEY) {
      return res.status(503).json({ ok: false, error: 'AI service not configured' });
    }
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const msg = await client.messages.create({
      model: process.env.ANTHROPIC_MODEL || 'claude-haiku-4-5-20251001',
      max_tokens: 500,
      messages: [{ role: 'user', content: prompt }],
    });
    res.json({ ok: true, data: msg.content[0].text });
  } catch (e) {
    console.error('[AI] analyze failed:', e.message);
    res.status(502).json({ ok: false, error: 'AI service unavailable' });
  }
});

// ── Start ─────────────────────────────────────────────────────────────────────
async function start() {
  // 1. Start HTTP server FIRST — Render health check must pass quickly
  server.listen(PORT, '0.0.0.0', () => {
    console.log('');
    console.log('┌─────────────────────────────────────────────┐');
    console.log('│  BreakoutIntel V2 — Live                    │');
    console.log(`│  Port: ${PORT}                                   │`);
    console.log('│  Dashboard: /                               │');
    console.log('│  Health:    /health                         │');
    console.log('│  API:       /market/indices                 │');
    console.log('└─────────────────────────────────────────────┘');
  });

  // ── Free-tier keep-alive ─────────────────────────────────────────────────
  // Render free instances spin down after ~15 min without inbound HTTP, and
  // GitHub scheduled cron is often delayed well past its 5-minute cadence, so
  // cron fills used to hit a sleeping instance (503s). Ping our own public
  // /health every 10 min to stay warm. Disable with KEEPALIVE_DISABLED=true.
  if (process.env.KEEPALIVE_DISABLED !== 'true' && process.env.RENDER_EXTERNAL_URL) {
    const keepAliveUrl = `${String(process.env.RENDER_EXTERNAL_URL).replace(/\/+$/, '')}/health`;
    const axios = require('axios');
    const keepAlivePing = async () => {
      try {
        const r = await axios.get(keepAliveUrl, {
          timeout: 30000,
          headers: { 'User-Agent': 'breakoutintel-keepalive/1.0' },
          validateStatus: () => true,
        });
        if (r.status >= 400) console.warn('[KeepAlive] ping status', r.status);
      } catch (e) {
        console.warn('[KeepAlive] ping failed:', e.message);
      }
    };
    setInterval(keepAlivePing, 10 * 60 * 1000);
    console.log('[KeepAlive] self-ping enabled →', keepAliveUrl);
  }

  // 2. Connect Redis (optional — MUST NOT block startup)
  //
  // It previously did block, despite the comment. The reconnect strategy always
  // returned a delay, so the client retried forever; on a bad credential
  // (WRONGPASS) connect() neither resolved nor rejected, the await hung, the
  // catch never fired, and PostgreSQL below was never reached. A wrong Redis
  // password took the whole application down — no database, no Holdings module —
  // while /health still cheerfully reported "ok".
  //
  // Now: give up after a few attempts, and cap the whole thing with a timeout so
  // no Redis failure mode can stall the boot. Redis is a cache; losing it must
  // degrade performance, never availability.
  if (process.env.REDIS_URL) {
    try {
      const { createClient } = require('redis');
      redisClient = createClient({
        url: process.env.REDIS_URL,
        socket: {
          connectTimeout: 5000,
          // Returning an Error ends the retry loop and rejects connect().
          reconnectStrategy: (retries) =>
            retries >= 3 ? new Error('Redis unreachable after 3 attempts') : Math.min(retries * 300, 1000),
        },
      });
      redisClient.on('error', (e) => console.warn('[Redis]', e.message));

      // Belt and braces: even a client that never settles cannot hold up boot.
      await Promise.race([
        redisClient.connect(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('connect timed out after 10s')), 10000)),
      ]);

      console.log('[Redis] Connected ✓');
      // Init shared NSE session manager with Redis (UA rotation + cookie cache)
      require('./services/nseSession').init(redisClient);
    } catch (e) {
      console.warn('[Redis] Unavailable — running without cache:', e.message);
      try { await redisClient?.destroy?.(); } catch { /* already dead */ }
      redisClient = null;
      require('./services/nseSession').init(null);
    }
  } else {
    console.log('[Redis] No REDIS_URL set — running without cache');
    require('./services/nseSession').init(null); // no Redis — session works without cache
  }

  // 3. Connect PostgreSQL (optional — never blocks startup)
  if (process.env.DATABASE_URL) {
    try {
      const { Pool } = require('pg');
      // Managed Postgres (Supabase/Neon) needs TLS. A local Docker postgres
      // service does not support SSL, so forcing it makes every query fail.
      const dbHost = (() => {
        try { return new URL(process.env.DATABASE_URL).hostname; } catch { return ''; }
      })();
      const localDbHost = ['localhost', '127.0.0.1', 'postgres', 'db'].includes(dbHost);
      const useDbSSL = process.env.DATABASE_SSL === 'false'
        ? false
        : (process.env.DATABASE_SSL === 'true' || !localDbHost);
      db = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl: useDbSSL ? { rejectUnauthorized: false } : false,
        max: 3,                      // free tier: keep headroom for the DB console
        idleTimeoutMillis: 30000,    // release idle connections faster (free tier courtesy)
        // Neon auto-suspends its compute when idle, and a cold start can take
        // well over 5s. The old 5s timeout meant a sleeping database would fail
        // the probe below, hit the catch, and set db = null for the ENTIRE life
        // of the process — no retry, no recovery until the next deploy. That is
        // what leaves the app running databaseless with every DB-backed route
        // returning 503.
        connectionTimeoutMillis: 20000,
      });

      // Retry the probe with backoff: the first attempt is what wakes a
      // suspended Neon compute, so it is the one most likely to time out.
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await db.query('SELECT 1');
          break;
        } catch (e) {
          if (attempt === 3) throw e;
          console.warn(`[PostgreSQL] Probe ${attempt}/3 failed (${e.message}) — retrying...`);
          await new Promise(r => setTimeout(r, 2000 * attempt));
        }
      }
      console.log('[PostgreSQL] Connected ✓');

      // Run schema + migrations (idempotent — safe on every startup)
      const runMigrations = require('./models/migrate');
      await runMigrations(db);

      // Instantiate portfolio service now that DB is available
      // market is passed after it is initialised in step 4 below;
      // portfolioService holds a reference so it will be live by the time
      // any route is called.
      const PortfolioService  = require('./services/portfolioService');
      const TransactionService = require('./services/transactionService');
      const AnalyticsService   = require('./services/analyticsService');
      portfolio    = new PortfolioService(db, null); // market injected after step 4
      transactions = new TransactionService(db);
      analytics    = new AnalyticsService(db, null); // market injected after step 4
      console.log('[Portfolio] Service ready ✓');
      console.log('[Transactions] Service ready ✓');
      console.log('[Analytics] Service ready ✓');

      const IntelligenceService = require('./services/intelligenceService');
      intelligence = new IntelligenceService(db, null, analytics, null);
      console.log('[Intelligence] Service ready ✓');

      // ── Register intelligence router now that the service is live ──────────
      // Must be registered here (not at module load time) so the router
      // receives the real IntelligenceService instance, not null.
      const intelligenceRouter = require('./routes/intelligence');
      app.use('/portfolio/intelligence', intelligenceRouter(intelligence));
      console.log('[Intelligence] Routes registered ✓');

      const NewsIntelligenceService = require('./services/newsIntelligence');
      newsIntelligence = new NewsIntelligenceService(db, redisClient || {
        get: async () => null, setEx: async () => null, del: async () => null,
      }, null); // nseData injected after market services init
      console.log('[NewsIntelligence] Service ready ✓');

      // ── Holdings Auth (PR-0) ───────────────────────────────────────────────
      // Guards the /holdings-intel/* namespace. The /portfolio/* namespace is
      // guarded separately by requirePortfolioAuth above, which verifies the
      // same Holdings JWT and sets req.userId.
      //
      // Own try/catch on purpose: the enclosing catch sets db = null, so an
      // unguarded throw here (e.g. a missing HOLDINGS_JWT_SECRET) would take
      // down the existing portfolio, intelligence and news services with it.
      //
      // Fails CLOSED: if the secret is absent the router never mounts, and the
      // guard registered before the SPA catch-all answers the whole namespace
      // with 503. It can never become reachable-but-unauthenticated.
      try {
        const holdingsAuthRoutes = require('./routes/holdingsAuthRoutes');
        app.use('/holdings-intel/auth', holdingsAuthRoutes(db));
        holdingsAuthed = true;
        console.log('[HoldingsAuth] Routes registered ✓');

        // ── Holdings Intelligence (PR-1a) ────────────────────────────────────
        // Broker-synced personal holdings, imported from Zerodha Console exports.
        // Entirely separate from the scanner trade journal behind /portfolio/*.
        // Mounted only when auth is live — the data must never be reachable
        // without a verified identity.
        const BrokerHoldingsService = require('./holdings/brokerHoldingsService');
        brokerHoldings = new BrokerHoldingsService(db, null); // market injected after step 4

        const HoldingsAnalyticsService = require('./holdings/holdingsAnalyticsService');
        holdingsAnalytics = new HoldingsAnalyticsService(brokerHoldings, null); // market injected after step 4

        // Research + assistant are DETERMINISTIC — no LLM, no API key, no cost.
        const HoldingsResearchService = require('./holdings/holdingsResearchService');
        const HoldingsAssistant       = require('./holdings/holdingsAssistant');
        holdingsResearch  = new HoldingsResearchService(brokerHoldings, null, db);
        holdingsAssistant = new HoldingsAssistant(brokerHoldings, holdingsAnalytics, null);

        const holdingsIntelRoutes = require('./routes/holdingsIntel');
        app.use('/holdings-intel', holdingsIntelRoutes(
          db, brokerHoldings, holdingsAnalytics, holdingsResearch, holdingsAssistant
        ));
        console.log('[HoldingsIntel] Service + analytics + research + assistant registered ✓');
      } catch (e) {
        holdingsAuthed = false;
        brokerHoldings = null;
        holdingsAnalytics = null;
        holdingsResearch  = null;
        holdingsAssistant = null;
        console.warn('[HoldingsAuth] Disabled (non-fatal):', e.message);
      }
    } catch (e) {
      console.warn('[PostgreSQL] Unavailable — running without DB:', e.message);
      db = null;
    }
  } else {
    console.log('[PostgreSQL] No DATABASE_URL set — running without DB');
  }

  // 4. Load market services
  try {
    const MarketDataService = require('./services/marketData');
    const ScannerService = require('./services/scanner');
    const NSEDataService = require('./services/nseData');
    const WebSocketServer = require('./services/websocket');

    // Pass null-safe redis (services handle null gracefully)
    const safeRedis = redisClient || {
      get: async () => null,
      set: async () => null,
      setEx: async () => null,
      del: async () => null,
      isReady: false,
    };

    market   = new MarketDataService(safeRedis, db);
    nseData  = new NSEDataService(safeRedis);
    scanner  = new ScannerService(safeRedis, nseData);
    
    // Initialize universe service
    const UniverseService = require('./services/universeService');
    universeService = new UniverseService(db, { nseData });
    // Start background refresh but don't await (non-blocking)
    universeService.init().catch(e => console.warn('[UniverseService] Initial load failed:', e.message));
    universeService.startScheduler();
    
    // Pass existing instances — WebSocket reuses them instead of creating a second scanner
    // AlertsEngine — must be created before WebSocket so WS can broadcast alerts
    const AlertsEngine = require('./services/alertsEngine');
    alertsEngine = new AlertsEngine(db, safeRedis);
    console.log('[AlertsEngine] System alert pipeline ready ✓');

    wss      = new WebSocketServer(server, safeRedis, { market, scanner, alerts: alertsEngine });

    console.log('[Market] Data service ready ✓');
    console.log('[NSEData] NSE data service ready ✓');
    console.log('[UniverseService] NSE equity list service ready ✓');
    console.log('[Scanner] Breakout scanner ready ✓');
    console.log('[WebSocket] Streaming on /ws ✓');

    // Give MarketDataService the scanner, so getAdvanceDecline() can read the
    // scanner's Yahoo-priced universe instead of NSE (which blocks datacenter IPs
    // and hung the top-bar A/D, Market Health, and Market Sentiment).
    if (market && scanner) {
      market.scanner = scanner;
      console.log('[Market] Scanner injected for breadth ✓');
    }

    // ── OHLCV store sync (Phase 1) ────────────────────────────────────────────
    // Only meaningful with PostgreSQL; reads are DB-first inside
    // MarketDataService.fetchDailyOHLCV(). The scheduler is best-effort on
    // Render free tier; POST /cron/bars is the reliable external trigger.
    if (db && market?.barStore?.isEnabled()) {
      try {
        const BarSync = require('./services/barSync');
        barSync = new BarSync(db, market, {
          universeService,
          onRefresh: () => {
            if (scannerDirectory && typeof scannerDirectory.invalidateTechnicalCache === 'function') {
              scannerDirectory.invalidateTechnicalCache();
            }
          },
        });
        if (process.env.BAR_SYNC_ENABLED !== 'false') {
          barSync.startScheduler();
        } else {
          console.log('[BarSync] Scheduler disabled (BAR_SYNC_ENABLED=false)');
        }
        console.log('[BarSync] OHLCV store sync ready ✓');
      } catch (e) {
        console.warn('[BarSync] Failed to start (non-fatal):', e.message);
        barSync = null;
      }
    }

    // ── Scanner Directory (29 fundamental + swing scanners) ──────────────────
    // Own try/catch: a failure here must not prevent the existing scanner,
    // portfolio and consensus engines from starting. Fundamental evaluation
    // uses only cached snapshots; swing evaluation uses stored bars.
    try {
      const FundamentalsService = require('./services/fundamentalsService');
      const ScannerDirectoryService = require('./services/scannerDirectoryService');
      fundamentals = new FundamentalsService(db);
      scannerDirectory = new ScannerDirectoryService({
        db,
        market,
        barStore: market?.barStore || null,
        fundamentals,
        universeService,
      });
      app.use('/scanner-directory', require('./routes/scannerDirectory')(scannerDirectory));
      console.log('[ScannerDirectory] 29 scanners + fundamentals cache ready ✓');
//
// Automatic Fundamentals Sync Scheduler
// Processes NSE universe symbols in batches to respect Screener.in rate limits
// Runs every 30 minutes, processing one batch per run
// Until all ~2654 symbols are caught up, then cycles repeatedly
// Logs progress to console for monitoring
if (process.env.FUNDAMENTALS_SYNC_DISABLED !== 'true' && fundamentals && universeService && typeof universeService.getUniverse === 'function') {
  (async () => {
    try {
      const universe = await universeService.getUniverse();
      const allSymbols = universe.entries.map(e => String(e.sym || '').replace(/\.NS$/i, '').toUpperCase()).filter(Boolean);
      
      if (!allSymbols || !allSymbols.length) {
        console.log('[Fundamentals] No NSE symbols configured - skipping auto-sync');
        return;
      }
      
      console.log('[Fundamentals] Auto-sync starting for', allSymbols.length, 'NSE symbols');
      
      const BATCH_SIZE = 25; // Screener.in recommended batch limit
      const BATCH_PAUSE_MS = 60 * 1000; // short pause between batches
      const IDLE_PAUSE_MS = Math.min(Math.max(parseInt(process.env.FUNDAMENTALS_IDLE_PAUSE_MS || String(2 * 60 * 60 * 1000), 10) || 2 * 60 * 60 * 1000, 60 * 1000), 24 * 60 * 60 * 1000);
      const FULL_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours between full cycles
      
      const RATE_LIMIT_BACKOFF_MS = 2 * 60 * 1000;  // first cooldown after a 429
      const RATE_LIMIT_BACKOFF_MAX_MS = 30 * 60 * 1000;
      let batchNo = 0;
      let rateLimitStreak = 0;
      const syncNextBatch = async () => {
        batchNo++;
        try {
          // Pass the full list minus symbols recently handed out to external
          // fetchers (GH runners claim 15 min); syncSymbols skips fresh symbols
          // and takes the next `limit` missing/stale ones.
          const nowMs = Date.now();
          const pending = allSymbols.filter(s => {
            const exp = runnerClaims.get(s);
            return !(exp && exp > nowMs);
          });
          const r = await fundamentals.syncSymbols(pending, { limit: BATCH_SIZE });
          if (r.stored > 0 && scannerDirectory && typeof scannerDirectory.invalidateFundamentalCache === 'function') {
            scannerDirectory.invalidateFundamentalCache();
          }
          if (r.attempted > 0 || r.rateLimited) {
            console.log('[Fundamentals] Sync batch', batchNo, JSON.stringify({
              attempted: r.attempted, stored: r.stored, failed: r.failed,
              skippedFresh: r.skippedFresh, deferred: r.deferred,
              rateLimited: r.rateLimited, durationMs: r.durationMs,
            }));
          }
          if (r.rateLimited) {
            rateLimitStreak++;
            console.warn('[Fundamentals] Screener rate-limited the batch (streak ' + rateLimitStreak + '); backing off before next attempt');
          } else if (r.attempted > 0) {
            rateLimitStreak = 0;
          }
          return r;
        } catch (e) {
          console.warn('[Fundamentals] Batch sync error:', e.message);
          return null;
        }
      };
      
      // Chain batches continuously: as soon as one finishes, pause briefly then
      // take the next slice of missing/stale symbols. Once everything is fresh
      // syncSymbols skips everything and the loop backs off to an idle sleep so
      // the free-tier Postgres can scale to zero between checks.
      // On a Screener 429, back off exponentially (2, 4, 8, 16, 30 min cap) so
      // repeated failed probes don't extend the upstream penalty.
      while (true) {
        const r = await syncNextBatch();
        let pauseMs = BATCH_PAUSE_MS;
        if (r && r.rateLimited) {
          const exp = Math.min(Math.max(rateLimitStreak - 1, 0), 4);
          pauseMs = Math.min(RATE_LIMIT_BACKOFF_MS * Math.pow(2, exp), RATE_LIMIT_BACKOFF_MAX_MS);
          console.warn('[Fundamentals] Rate-limit backoff: waiting ' + Math.round(pauseMs / 1000) + 's');
        } else if (r && !r.busy && r.attempted === 0) {
          pauseMs = IDLE_PAUSE_MS;
        }
        await new Promise(res => setTimeout(res, pauseMs));
      }
      
      // Refresh the symbol list periodically so newly listed NSE equities are covered
      setInterval(async () => {
        try {
          const u = await universeService.getUniverse();
          const fresh = u.entries.map(e => String(e.sym || '').replace(/\.NS$/i, '').toUpperCase()).filter(Boolean);
          if (fresh.length) {
            allSymbols.length = 0;
            allSymbols.push(...fresh);
            console.log('[Fundamentals] Symbol list refreshed:', allSymbols.length);
          }
        } catch (e) {
          console.warn('[Fundamentals] Symbol list refresh failed:', e.message);
        }
      }, FULL_REFRESH_INTERVAL_MS);
      
    } catch (e) {
      console.warn('[Fundamentals] Auto-scheduler initialization error:', e.message);
    }
  })();
}

// ── GitHub Actions dispatch: fill fundamentals from fresh runner egress IPs ──
// Render's own IP is capped by Screener (~8 per window), so while the cache is
// incomplete the app dispatches the `fundamentals-fill.yml` workflow at a steady
// cadence. Each run fans out 8 shards that claim missing symbols via
// /cron/fundamentals/next and POST snapshots to /cron/fundamentals/ingest.
// Requires a GitHub token with Actions:write on the repo (GH_DISPATCH_TOKEN).
if (process.env.GH_DISPATCH_DISABLED !== 'true' && process.env.GH_DISPATCH_TOKEN && fundamentals && universeService && typeof universeService.getUniverse === 'function') {
  (async () => {
    try {
      const axios = require('axios');
      const ghRepo = process.env.GH_DISPATCH_REPO || 'Soleman1992/breakoutintel-v2';
      const ghWorkflow = process.env.GH_DISPATCH_WORKFLOW || 'fundamentals-fill.yml';
      const intervalMs = Math.min(Math.max(parseInt(process.env.GH_DISPATCH_INTERVAL_MS || '240000', 10) || 240000, 60000), 3600000);
      const idleIntervalMs = Math.min(Math.max(parseInt(process.env.GH_DISPATCH_IDLE_INTERVAL_MS || String(2 * 60 * 60 * 1000), 10) || 2 * 60 * 60 * 1000, 60000), 24 * 3600 * 1000);
      const maxCount = Math.min(Math.max(parseInt(process.env.GH_DISPATCH_MAX_COUNT || '25', 10) || 25, 1), 25);
      const shards = 8;
      const dispatchUrl = `https://api.github.com/repos/${ghRepo}/actions/workflows/${encodeURIComponent(ghWorkflow)}/dispatches`;
      ghDispatchState.enabled = true;
      console.log('[GH Dispatch] Enabled for', ghWorkflow, 'every', Math.round(intervalMs / 1000) + 's (idle ' + Math.round(idleIntervalMs / 1000) + 's)');

      const tick = async () => {
        try {
          const universe = await universeService.getUniverse();
          const symbols = universe.entries.map(e => String(e.sym || '').replace(/\.NS$/i, '').toUpperCase()).filter(Boolean);
          if (!symbols.length) return;
          const stats = await fundamentals.cacheStats(symbols);
          if (stats.available === false) {
            ghDispatchState.missing = null;
            ghDispatchState.lastSkipReason = 'cacheStats unavailable: ' + (stats.error || 'unknown');
            return;
          }
          const fresh = stats.fresh || 0;
          const missing = Math.max(0, symbols.length - fresh);
          ghDispatchState.fresh = fresh;
          ghDispatchState.total = symbols.length;
          ghDispatchState.missing = missing;
          if (missing <= 0) {
            ghDispatchState.lastSkipReason = 'cache complete';
            return;
          }
          const count = Math.min(maxCount, Math.max(1, Math.ceil(missing / shards)));
          const resp = await axios.post(dispatchUrl, { ref: 'main', inputs: { count: String(count) } }, {
            headers: {
              Authorization: `Bearer ${process.env.GH_DISPATCH_TOKEN}`,
              Accept: 'application/vnd.github+json',
              'X-GitHub-Api-Version': '2022-11-28',
              'User-Agent': 'breakoutintel-fundamentals-dispatch/1.0',
            },
            timeout: 20000,
            validateStatus: () => true,
          });
          if (resp.status === 204) {
            ghDispatchState.dispatches++;
            ghDispatchState.lastDispatchAt = new Date().toISOString();
            ghDispatchState.lastError = null;
            ghDispatchState.lastSkipReason = null;
            console.log('[GH Dispatch] Triggered', ghWorkflow, 'count=' + count, 'missing=' + missing);
          } else {
            const body = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data || {});
            ghDispatchState.lastError = `HTTP ${resp.status}: ${String(body).slice(0, 200)}`;
            console.warn('[GH Dispatch] Failed:', ghDispatchState.lastError);
          }
        } catch (e) {
          ghDispatchState.lastError = e.message;
          console.warn('[GH Dispatch] Error:', e.message);
        }
      };

      while (true) {
        await tick();
        const pauseMs = ghDispatchState.missing === 0 ? idleIntervalMs : intervalMs;
        await new Promise(res => setTimeout(res, pauseMs));
      }
    } catch (e) {
      console.warn('[GH Dispatch] Initialization error:', e.message);
    }
  })();
}
      if (!db) {
        console.warn('[ScannerDirectory] DATABASE_URL missing — cached fundamentals unavailable until configured');
      }
    } catch (e) {
      console.warn('[ScannerDirectory] Failed to start (non-fatal):', e.message);
      fundamentals = null;
      scannerDirectory = null;
    }

    // ── Stock Observations — manual add from any scanner match or symbol ────
    // Track entry price / prev close, day move, total return, 1W and 15D
    // milestones for 15-day primary window (30-day max). Own try/catch.
    try {
      const ObservationService = require('./services/observationService');
      observationService = new ObservationService({
        db,
        market,
        barStore: market?.barStore || null,
        fundamentals,
        universeService,
      });
      app.use('/observations', require('./routes/observations')(observationService));
      console.log('[Observations] manual stock observation tracker ready ✓');
    } catch (e) {
      console.warn('[Observations] Failed to start (non-fatal):', e.message);
      observationService = null;
    }

    // Inject market into portfolio + analytics services
    if (portfolio) {
      portfolio.market = market;
      console.log('[Portfolio] Market service injected ✓');
    }
    if (analytics) {
      analytics.market = market;
      console.log('[Analytics] Market service injected ✓');
    }
    if (intelligence) {
      intelligence.market  = market;
      intelligence.scanner = scanner;
      console.log('[Intelligence] Market + Scanner injected ✓');
    }
    if (brokerHoldings) {
      brokerHoldings.market = market;
      console.log('[HoldingsIntel] Market service injected ✓');
    }
    if (holdingsAnalytics) {
      holdingsAnalytics.market = market;
      console.log('[HoldingsAnalytics] Market service injected ✓');
    }
    if (holdingsResearch)  holdingsResearch.market  = market;
    if (holdingsAssistant) holdingsAssistant.market = market;
    if (newsIntelligence) {
      newsIntelligence.nse = nseData;
      console.log('[NewsIntelligence] NSE data service injected ✓');

      // ── Startup refresh (free-tier compatible) ───────────────────────────────
      // No separate worker process on Render free tier. Instead, trigger the
      // first news refresh 90 seconds after startup — lets the health check
      // pass and the scanner settle before news work begins. Subsequent
      // refreshes are lazy-triggered by the first stale request (every 20 min).
      setTimeout(() => {
        if (!newsIntelligence) return;
        console.log('[NewsIntelligence] Running startup refresh...');
        newsIntelligence.refresh()
          .catch(e => console.warn('[NewsIntelligence] Startup refresh error:', e.message));
      }, 90_000);
      console.log('[NewsIntelligence] Startup refresh scheduled (90s) ✓');
    }
  } catch (e) {
    console.error('[Services] Load error (non-fatal):', e.message);
  }

  // 5. Ranking Orchestrator (consensus engine pipeline)
  try {
    const RankingOrchestrator = require('./services/rankingOrchestrator');
    rankingOrch = new RankingOrchestrator(market, db, redisClient, wss);
    rankingOrch.startScheduler();
    console.log('[RankingOrch] Consensus engine pipeline ready ✓');
    // Initial freshness check deferred 120s to let the server stabilise. The
    // old code always rescanned LARGECAP only, which is why production showed
    // just 74 records. Full scan only when the last completed run is stale.
    setTimeout(() => {
      if (!rankingOrch) return;
      console.log('[RankingOrch] Checking ranking freshness...');
      rankingOrch.ensureFresh({ maxAgeMs: 2 * 3600 * 1000 })
        .then(r => {
          if (r?.skipped) console.log('[RankingOrch] Initial scan skipped:', r.reason || 'fresh');
          else console.log('[RankingOrch] Initial scan complete');
        })
        .catch(e => console.warn('[RankingOrch] Initial scan error:', e.message));
    }, 120_000);
    console.log('[RankingOrch] Initial scan scheduled (120s) ✓');
  } catch (e) {
    console.warn('[RankingOrch] Failed to start (non-fatal):', e.message);
  }

  // 6. Validation Engine (Phase 8)
  try {
    const ValidationEngine = require('./engines/validationEngine');
    validationEng = new ValidationEngine(db);
    console.log('[Validation] Anti-overfitting engine ready ✓');
  } catch (e) {
    console.warn('[Validation] Failed to start (non-fatal):', e.message);
  }

  // ── Alert Intelligence Routes ─────────────────────────────────────────────
  // System-generated alerts from scanner + news. No user auth required.

  // GET /alerts/breakout — live breakout alerts (from last scanner run)
  app.get('/alerts/breakout', async (req, res) => {
    try {
      if (!alertsEngine) return res.json({ ok: true, data: [], message: 'Alert engine initializing' });
      const live = alertsEngine.getBreakoutAlerts();
      if (live.length) {
        const { data, pagination } = applyListParams(live, req);
        return res.json({ ok: true, data, ...pagination, source: 'live' });
      }
      // Fallback: fetch from DB if in-memory cache is empty (cold start)
      const hist = await alertsEngine.getHistoricalAlerts({ type: 'breakout', hours: 8 });
      if (hist.ok === false) {
        return res.status(500).json({ ok: false, error: hist.error || 'Alert query failed', data: [], total: 0 });
      }
      const { data, pagination } = applyListParams(hist.data || [], req);
      res.json({ ok: true, data, ...pagination, total: hist.total, source: 'historical' });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /alerts/volume — live volume alerts (from last scanner run)
  app.get('/alerts/volume', async (req, res) => {
    try {
      if (!alertsEngine) return res.json({ ok: true, data: [], message: 'Alert engine initializing' });
      const live = alertsEngine.getVolumeAlerts();
      if (live.length) {
        const { data, pagination } = applyListParams(live, req);
        return res.json({ ok: true, data, ...pagination, source: 'live' });
      }
      const hist = await alertsEngine.getHistoricalAlerts({ type: 'volume', hours: 8 });
      if (hist.ok === false) {
        return res.status(500).json({ ok: false, error: hist.error || 'Alert query failed', data: [], total: 0 });
      }
      const { data, pagination } = applyListParams(hist.data || [], req);
      res.json({ ok: true, data, ...pagination, total: hist.total, source: 'historical' });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /alerts/news — live news alerts (from news_items with AI scoring)
  app.get('/alerts/news', async (req, res) => {
    try {
      if (!alertsEngine) return res.json({ ok: true, data: [], message: 'Alert engine initializing' });
      const alerts = await alertsEngine.generateNewsAlerts();
      const { data, pagination } = applyListParams(alerts, req);
      res.json({ ok: true, data, ...pagination, source: 'news_intelligence' });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /alerts/recent — all recent alerts from DB (combined)
  app.get('/alerts/recent', async (req, res) => {
    try {
      if (!alertsEngine) return res.json({ ok: true, data: [], message: 'Alert engine initializing' });
      const hours  = Math.min(parseInt(req.query.hours || '24'), 72);
      const type   = req.query.type || null;
      const result = await alertsEngine.getHistoricalAlerts({ type, hours });
      if (result.ok === false) {
        return res.status(500).json({ ok: false, error: result.error || 'Alert query failed', data: [], total: 0 });
      }
      const { data, pagination } = applyListParams(result.data || [], req);
      res.json({ ok: true, data, ...pagination, total: result.total });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /alerts/stats — alert statistics
  app.get('/alerts/stats', async (req, res) => {
    try {
      if (!alertsEngine) return res.json({ ok: true, data: null, message: 'Alert engine initializing' });
      res.json(await alertsEngine.getStats());
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // ── News Intelligence Center ───────────────────────────────────────────────
  // All routes return { ok, data } — gracefully degrade when service not ready.

  // GET /news — paginated list with optional ?category=&sentiment= filters
  app.get('/news', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [], message: 'News service initializing' });
      const limit    = Math.min(parseInt(req.query.limit  || '30'), 100);
      const offset   = Math.max(parseInt(req.query.offset || '0'),  0);
      const category = req.query.category  || null;
      const sentiment= req.query.sentiment || null;
      const result   = await newsIntelligence.getNews({ limit, offset, category, sentiment });
      res.json(result);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // ── Rankings API (consensus engine — Phase 7) ───────────────────────────────

  // GET /rankings — top ranked stocks, filterable by category/tier/minScore
  app.get('/rankings', async (req, res) => {
    try {
      if (!rankingOrch) return res.json({ ok: true, data: [], message: 'Ranking engine initializing' });
      const category = req.query.category?.toUpperCase() || null;
      const tier     = req.query.tier?.toUpperCase()     || null;
      const minScore = parseInt(req.query.minScore || '0');
      const limit    = Math.min(parseInt(req.query.limit || '50'), 200);
      const data = await rankingOrch.getTopRankings({ category, tier, minScore, limit });
      res.json({ ok: true, data, count: data.length, source: 'redis' });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /rankings/status — scan state + last run metadata
  app.get('/rankings/status', async (req, res) => {
    try {
      const status = rankingOrch ? await rankingOrch.getStatus()
                                 : { isRunning: false, lastRunId: null };
      res.json({ ok: true, data: status });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /rankings/rejects — rejected/failed stocks with reasons (latest run)
  app.get('/rankings/rejects', async (req, res) => {
    try {
      if (!rankingOrch) return res.json({ ok: true, data: [], count: 0 });
      const category = req.query.category?.toUpperCase() || null;
      const limit    = Math.min(parseInt(req.query.limit || '100'), 1000);
      const data = await rankingOrch.getRejects({ category, limit });
      res.json({ ok: true, data, count: data.length, source: 'redis' });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /rankings/stock/:ticker — full consensus record for one stock
  app.get('/rankings/stock/:ticker', async (req, res) => {
    try {
      if (!rankingOrch) return res.status(503).json({ ok: false, error: 'Ranking engine initializing' });
      const data = await rankingOrch.getStockConsensus(req.params.ticker.toUpperCase());
      if (!data) return res.status(404).json({ ok: false, error: 'Stock not in latest ranking snapshot' });
      res.json({ ok: true, data });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // POST /rankings/scan — manually trigger a full scan (admin use)
  app.post('/rankings/scan', async (req, res) => {
    try {
      if (!rankingOrch) return res.status(503).json({ ok: false, error: 'Ranking engine not ready' });
      if (rankingOrch.isRunning) return res.json({ ok: true, message: 'Scan already running' });
      res.json({ ok: true, message: 'Full ranking scan triggered', runningAt: new Date().toISOString() });
      rankingOrch.runScan({})
        .catch(e => console.warn('[RankingOrch] Manual scan error:', e.message));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /rankings/validate — Phase 8 anti-overfitting validation report
  app.get('/rankings/validate', async (req, res) => {
    try {
      if (!validationEng) return res.status(503).json({ ok: false, error: 'Validation engine not ready' });
      const report = await validationEng.runValidation();
      res.json(report);
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /signals/performance — forward outcomes of published consensus signals.
  // Joins consensus_results history with symbol_bars; feature-flagged by
  // SIGNAL_OUTCOMES_ENABLED. Pending signals are reported, never counted as 0%.
  app.get('/signals/performance', async (req, res) => {
    try {
      const signalPerformance = require('./services/signalPerformance');
      const result = await signalPerformance.getPerformance(db, {
        days:    req.query.days,
        horizon: req.query.horizon,
        limit:   req.query.limit,
        ticker:  req.query.ticker || null,
      });
      res.json({ ok: true, data: result });
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // POST /cron/rankings — authenticated external scheduler trigger.
  // Render free tier sleeps, so an in-process setInterval cannot be the only
  // scheduler. Call from GitHub Actions with Bearer CRON_SECRET.
  app.post('/cron/rankings', async (req, res) => {
    try {
      const auth = verifyCronRequest(req);
      if (!auth.configured) {
        return res.status(503).json({
          ok: false,
          error: 'CRON_SECRET is not configured on the server',
        });
      }
      if (!auth.ok) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
      if (!rankingOrch) {
        return res.status(503).json({ ok: false, error: 'Ranking engine not ready' });
      }
      if (rankingOrch.isRunning) {
        return res.status(202).json({ ok: true, message: 'Scan already running' });
      }

      const force = req.query.force === '1' || req.query.force === 'true';
      if (force) {
        rankingOrch.runScan()
          .catch(e => console.warn('[Cron] Ranking scan error:', e.message));
        return res.status(202).json({ ok: true, message: 'Forced full ranking scan started' });
      }

      rankingOrch.ensureFresh({ maxAgeMs: parseInt(process.env.CRON_MAX_AGE_MS || String(3 * 3600 * 1000), 10) })
        .then(r => {
          if (r?.skipped) console.log('[Cron] Ranking scan skipped:', r.reason || 'fresh');
        })
        .catch(e => console.warn('[Cron] Ranking scan error:', e.message));

      return res.status(202).json({ ok: true, message: 'Freshness check accepted' });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // POST /cron/bars — authenticated OHLCV refresh (external scheduler).
  // ?full=1 refetches 1y per symbol (repair); default fetches the last month.
  app.post('/cron/bars', async (req, res) => {
    try {
      const auth = verifyCronRequest(req);
      if (!auth.configured) {
        return res.status(503).json({ ok: false, error: 'CRON_SECRET is not configured on the server' });
      }
      if (!auth.ok) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
      if (!barSync) {
        return res.status(503).json({ ok: false, error: 'Bar store not configured (DATABASE_URL required)' });
      }
      if (barSync.isRunning) {
        return res.status(202).json({ ok: true, message: 'Bar refresh already running' });
      }
      const full = req.query.full === '1' || req.query.full === 'true';
      res.status(202).json({ ok: true, message: full ? 'Full bar refresh started' : 'Bar refresh started' });
      barSync.refresh(full ? { range: '1y' } : {})
        .then(r => console.log('[Cron] Bar refresh:', JSON.stringify(r)))
        .catch(e => console.warn('[Cron] Bar refresh error:', e.message));
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // POST /cron/fundamentals — authenticated, throttled, resumable Screener sync.
  // Runs in the background and processes a small batch of missing/stale symbols
  // per call. Sequential pacing can take ~40s for 8 symbols, so the HTTP call
  // returns 202 immediately; a scheduler can call again later.
  app.post('/cron/fundamentals', async (req, res) => {
    try {
      const auth = verifyCronRequest(req);
      if (!auth.configured) {
        return res.status(503).json({ ok: false, error: 'CRON_SECRET is not configured on the server' });
      }
      if (!auth.ok) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
      if (!fundamentals) {
        return res.status(503).json({ ok: false, error: 'Fundamentals service not configured' });
      }
      if (process.env.FUNDAMENTALS_SYNC_DISABLED === 'true') {
        return res.status(503).json({ ok: false, error: 'Fundamentals sync paused (FUNDAMENTALS_SYNC_DISABLED=true)' });
      }
      if (!db) {
        return res.status(503).json({ ok: false, error: 'DATABASE_URL required to persist fundamentals' });
      }
      if (fundamentals.isSyncing) {
        return res.status(202).json({ ok: true, message: 'Fundamentals sync already running', status: fundamentals.syncStatus() });
      }
      const limitRaw = parseInt(req.query.limit || '8', 10);
      const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 8, 1), 25);
      const force = req.query.force === '1' || req.query.force === 'true';
      let symbols = null;
      if (universeService && typeof universeService.getUniverse === 'function') {
        try {
          const u = await universeService.getUniverse();
          symbols = u.entries.map(e => String(e.sym || '').replace(/\.NS$/i, '').toUpperCase()).filter(Boolean);
        } catch (e) {
          console.warn('[Cron] Universe load failed, falling back to static:', e.message);
        }
      }
      if (!symbols || !symbols.length) {
        const { UNIVERSE } = require('./services/universe');
        symbols = UNIVERSE.map(u => u.sym);
      }
      const prev = fundamentals.lastSync;
      const lastSync = prev ? {
        attempted: prev.attempted, stored: prev.stored, failed: prev.failed,
        rateLimited: prev.rateLimited, retryAfterMs: prev.retryAfterMs,
        failures: (prev.failures || []).slice(0, 3),
        durationMs: prev.durationMs, finishedAt: prev.finishedAt,
      } : null;
      res.status(202).json({ ok: true, message: 'Fundamentals sync accepted', limit, force, universe: symbols.length, lastSync });
      fundamentals.syncSymbols(symbols, { limit, force })
        .then(r => console.log('[Cron] Fundamentals sync:', JSON.stringify({
          attempted: r.attempted, stored: r.stored, failed: r.failed,
          skippedFresh: r.skippedFresh, deferred: r.deferred,
          rateLimited: r.rateLimited, durationMs: r.durationMs,
        })))
        .catch(e => console.warn('[Cron] Fundamentals sync error:', e.message));
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
   });

  // GET /cron/fundamentals/status — read-only sync diagnostics (no side effects)
  app.get('/cron/fundamentals/status', (req, res) => {
    const auth = verifyCronRequest(req);
    if (!auth.configured) {
      return res.status(503).json({ ok: false, error: 'CRON_SECRET is not configured on the server' });
    }
    if (!auth.ok) {
      return res.status(401).json({ ok: false, error: 'Unauthorized' });
    }
    if (!fundamentals) {
      return res.status(503).json({ ok: false, error: 'Fundamentals service not configured' });
    }
    res.json({ ok: true, sync: fundamentals.syncStatus(), ghDispatch: ghDispatchState });
  });

  // GET /cron/fundamentals/next — auth; hand out the next N missing/stale
  // symbols and claim them briefly so parallel external fetchers (GitHub
  // Actions runners on different IPs) and the in-app loop never duplicate work.
  app.get('/cron/fundamentals/next', async (req, res) => {
    try {
      const auth = verifyCronRequest(req);
      if (!auth.configured) {
        return res.status(503).json({ ok: false, error: 'CRON_SECRET is not configured on the server' });
      }
      if (!auth.ok) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
      if (!fundamentals || !db) {
        return res.status(503).json({ ok: false, error: 'Fundamentals cache not configured' });
      }
      const limitRaw = parseInt(req.query.limit || '8', 10);
      const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 8, 1), 50);
      let symbols = null;
      if (universeService && typeof universeService.getUniverse === 'function') {
        try {
          const u = await universeService.getUniverse();
          symbols = u.entries.map(e => String(e.sym || '').replace(/\.NS$/i, '').toUpperCase()).filter(Boolean);
        } catch (e) {
          console.warn('[Cron] Universe load failed for next-symbols:', e.message);
        }
      }
      if (!symbols || !symbols.length) {
        const { UNIVERSE } = require('./services/universe');
        symbols = UNIVERSE.map(u => u.sym);
      }
      const fresh = await fundamentals._freshSymbolSet(symbols);
      // Claim filtering + claiming must stay on one synchronous tick (no await
      // between) so simultaneous runner calls receive disjoint symbol sets.
      const nowMs = Date.now();
      for (const [s, exp] of runnerClaims) { if (exp <= nowMs) runnerClaims.delete(s); }
      const missing = symbols.filter(s => !fresh.has(s));
      const available = missing.filter(s => !runnerClaims.has(s));
      const picked = available.slice(0, limit);
      for (const s of picked) runnerClaims.set(s, nowMs + 15 * 60 * 1000);
      res.json({
        ok: true,
        total: symbols.length,
        fresh: fresh.size,
        missing: missing.length,
        claimed: missing.length - available.length,
        symbols: picked,
      });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  // POST /cron/fundamentals/ingest — auth; persist a snapshot fetched by an
  // external worker (GitHub Actions runner / local script) on another IP.
  app.post('/cron/fundamentals/ingest', async (req, res) => {
    try {
      const auth = verifyCronRequest(req);
      if (!auth.configured) {
        return res.status(503).json({ ok: false, error: 'CRON_SECRET is not configured on the server' });
      }
      if (!auth.ok) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
      if (!fundamentals || !db) {
        return res.status(503).json({ ok: false, error: 'Fundamentals cache not configured' });
      }
      const body = req.body || {};
      const symbol = String(body.symbol || '').replace(/\.NS$/i, '').trim().toUpperCase();
      const snapshot = body.snapshot;
      if (!symbol || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        return res.status(400).json({ ok: false, error: 'symbol and snapshot object required' });
      }
      const hasData = snapshot.name || snapshot.metrics || snapshot.profitLoss || snapshot.ratios || snapshot.balanceSheet;
      if (!hasData) {
        return res.status(400).json({ ok: false, error: 'snapshot has no recognizable fundamentals fields' });
      }
      const saved = await fundamentals.saveSnapshot(symbol, snapshot);
      if (saved && scannerDirectory && typeof scannerDirectory.invalidateFundamentalCache === 'function') {
        scannerDirectory.invalidateFundamentalCache();
      }
      res.json({ ok: true, symbol, saved });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

   // POST /cron/universe — authenticated NSE equity list refresh
   // Fetches latest NSE equity list and updates the database
   app.post('/cron/universe', async (req, res) => {
     try {
       const auth = verifyCronRequest(req);
       if (!auth.configured) {
         return res.status(503).json({ ok: false, error: 'CRON_SECRET is not configured on the server' });
       }
       if (!auth.ok) {
         return res.status(401).json({ ok: false, error: 'Unauthorized' });
       }
       if (!universeService) {
         return res.status(503).json({ ok: false, error: 'Universe service not configured' });
       }
       if (!db) {
         return res.status(503).json({ ok: false, error: 'DATABASE_URL required to persist universe' });
       }
       
       const force = req.query.force === '1' || req.query.force === 'true';
       const result = await universeService.refresh();
       console.log('[Cron] Universe refresh:', JSON.stringify({
         total: result.total,
         source: result.source,
         refreshedAt: result.refreshedAt,
         version: result.version,
         force,
         durationMs: universeService.lastRefresh?.durationMs || null,
       }));
       res.json({ ok: true, message: 'Universe refresh completed', ...result });
     } catch (e) {
       console.warn('[Cron] Universe refresh error:', e.message);
       res.status(500).json({ ok: false, error: e.message });
     }
   });

   // POST /cron/telegram — authenticated daily digest (opt-in).
  // Deduped per IST day unless ?force=1. No token/chat id in the response.
  app.post('/cron/telegram', async (req, res) => {
    try {
      const auth = verifyCronRequest(req);
      if (!auth.configured) {
        return res.status(503).json({ ok: false, error: 'CRON_SECRET is not configured on the server' });
      }
      if (!auth.ok) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }

      const telegram = require('./services/telegramNotifier');
      const cfg = telegram.configStatus();
      if (!cfg.enabled) {
        return res.json({ ok: true, skipped: true, reason: 'disabled' });
      }
      if (!cfg.configured) {
        return res.status(503).json({
          ok: false,
          error: 'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required',
        });
      }

      const force = req.query.force === '1' || req.query.force === 'true';
      const result = await telegram.sendDailyDigest({ rankingOrch, db, force });
      res.json({ ok: true, ...result });
    } catch (e) {
      res.status(502).json({ ok: false, error: e.message });
    }
  });

  // GET /news/breaking — items with impact_score >= 80 in last 6 hours
  app.get('/news/breaking', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [] });
      res.json(await newsIntelligence.getBreaking());
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /news/high-impact — items with impact_score >= 60 in last 24 hours
  app.get('/news/high-impact', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [] });
      const limit = Math.min(parseInt(req.query.limit || '20'), 50);
      res.json(await newsIntelligence.getHighImpact({ limit }));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /news/watchlist?symbols=RELIANCE,TCS,INFY — cross-references portfolio symbols
  app.get('/news/watchlist', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [] });
      const symbols = (req.query.symbols || '').split(',').map(s => s.trim()).filter(Boolean);
      res.json(await newsIntelligence.getWatchlistNews(symbols));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /news/stock/:symbol — all news for a specific NSE symbol
  app.get('/news/stock/:symbol', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [] });
      res.json(await newsIntelligence.getByStock(req.params.symbol));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /news/sector/:sector — news affecting a sector
  app.get('/news/sector/:sector', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [] });
      res.json(await newsIntelligence.getBySector(req.params.sector));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /news/trending — most-mentioned stocks in last 24 hours
  app.get('/news/trending', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [] });
      res.json(await newsIntelligence.getTrending());
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /news/stats — aggregate stats (total, scored, sentiment distribution)
  app.get('/news/stats', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: null });
      res.json(await newsIntelligence.getStats());
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /news/search?q=<term> — title / symbol / company search
  app.get('/news/search', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [] });
      const q     = (req.query.q || '').trim();
      if (!q) return res.status(400).json({ ok: false, error: 'q parameter required' });
      const limit = Math.min(parseInt(req.query.limit || '20'), 50);
      res.json(await newsIntelligence.search({ q, limit }));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // GET /news/timeline?symbol=RELIANCE&days=30 — day-by-day aggregation
  app.get('/news/timeline', async (req, res) => {
    try {
      if (!newsIntelligence) return res.json({ ok: true, data: [] });
      const symbol = req.query.symbol || null;
      const days   = Math.min(parseInt(req.query.days || '30'), 90);
      res.json(await newsIntelligence.getTimeline({ symbol, days }));
    } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
  });

  // ── Holdings namespace fail-closed guard (PR-0) ────────────────────────────
  // Registered immediately before the SPA catch-all, so it can only be reached
  // by a /holdings-intel/* request that no mounted holdings route handled.
  //
  // Without this, an unmounted holdings route falls through to app.get('*')
  // below and returns index.html with a 200 — which would silently mask a
  // misconfiguration (e.g. a missing HOLDINGS_JWT_SECRET) behind what looks
  // like a successful response. The namespace must always answer as an API.
  app.use('/holdings-intel', (req, res) => {
    if (!holdingsAuthed) {
      return res.status(503).json({
        ok: false,
        error: 'Holdings module unavailable — HOLDINGS_JWT_SECRET is not configured',
      });
    }
    return res.status(404).json({ ok: false, error: 'Not found' });
  });

  // ── Catch-all — explicit JSON 404, never files or source ────────────────────
  // The dashboard uses in-page view switching, so no server-side SPA fallback is
  // needed. Unknown paths (including old /backend/* source paths) 404 cleanly.
  app.use((req, res) => {
    res.status(404).json({ ok: false, error: 'Not found' });
  });

  app.use((err, req, res, next) => {
    console.error('[Error]', err.message);
    res.status(500).json({ ok: false, error: 'Internal server error' });
  });

  // Graceful shutdown
  const shutdown = async () => {
    console.log('[Shutdown] Graceful shutdown...');
    server.close();
    if (db) await db.end().catch(() => {});
    if (redisClient?.isReady) await redisClient.quit().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

start().catch((err) => {
  console.error('[Fatal]', err.message);
  process.exit(1);
});
