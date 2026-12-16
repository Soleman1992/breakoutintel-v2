/**
 * NseSessionManager — Shared NSE session + UA rotation
 *
 * PROBLEM SOLVED:
 *   Before this module, MarketDataService and NSEDataService each managed
 *   their own independent NSE session cookie. Both fired an nseindia.com GET
 *   in their constructor — two bursts from the same Render IP within
 *   milliseconds of each other. Cloudflare bot-detection saw the pattern
 *   and returned 403, leaving both services with no session cookie.
 *
 * WHAT THIS MODULE DOES:
 *   1. Single session  — one nseindia.com cookie shared across all services.
 *   2. UA rotation     — random User-Agent per attempt (defeats static fingerprinting).
 *   3. Backoff on 403  — retries at 0s → 5s → 15s → 45s with different UA each time.
 *   4. Redis cache     — stores last-good cookie; avoids NSE hit on hot restarts.
 *   5. 40-min interval — was 25-30 min; fewer hits = less bot-detection exposure.
 *   6. Singleton       — require('./nseSession') always returns the same instance.
 *
 * USAGE:
 *   const nseSession = require('./nseSession');
 *   nseSession.init(redisClient);               // once from index.js
 *   const headers = nseSession.headers();       // in any service
 *   const result  = await nseSession.get(url);  // built-in retry + UA rotation
 */

const axios = require('axios');

const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.6099.130 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36 Edg/122.0.0.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0',
];

function randomUA() {
  return UA_POOL[Math.floor(Math.random() * UA_POOL.length)];
}

const BASE_HEADERS = {
  'Accept':          '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
  'Referer':         'https://www.nseindia.com/',
  'Connection':      'keep-alive',
};

const REDIS_SESSION_KEY  = 'nse:session:cookie';
const REDIS_CIRCUIT_KEY  = 'nse:circuit:open_until';
const REFRESH_INTERVAL   = 40 * 60 * 1000;
const COOKIE_MAX_AGE     = 35 * 60 * 1000;
const CIRCUIT_OPEN_MS    = 10 * 60 * 1000; // datacenter-IP blocks do not heal in seconds
const REFRESH_TIMEOUT_MS = 8000;

class NseSessionManager {
  constructor() {
    this.redis       = null;
    this.cookie      = null;
    this.cookieAt    = 0;
    this._timer          = null;
    this._refreshPromise = null;
    this._openUntil      = 0;
    this._lastError      = null;
    this._failures       = 0;
  }

  _circuitOpen() {
    return Date.now() < this._openUntil;
  }

  _openCircuit(reason) {
    this._openUntil = Date.now() + CIRCUIT_OPEN_MS;
    this._lastError = reason;
    this._failures  = 0;
    console.warn(`[NSESession] Circuit open for ${CIRCUIT_OPEN_MS / 60000} min: ${reason}`);
    if (this.redis && this.redis.isReady) {
      this.redis.setEx(REDIS_CIRCUIT_KEY, Math.ceil(CIRCUIT_OPEN_MS / 1000), String(this._openUntil))
        .catch(function() {});
    }
  }

  _closeCircuit() {
    this._openUntil = 0;
    this._lastError = null;
    this._failures  = 0;
    if (this.redis && this.redis.isReady) {
      this.redis.del(REDIS_CIRCUIT_KEY).catch(function() {});
    }
  }

  status() {
    return {
      circuitOpen: this._circuitOpen(),
      openUntil:   this._openUntil || null,
      lastError:   this._lastError,
      hasCookie:   !!this.cookie,
    };
  }

  init(redisClient) {
    this.redis = redisClient;
    if (this._timer) clearTimeout(this._timer);
    this._restoreCircuit()
      .catch(function() {})
      .then(() => this._scheduleRefresh(0));
  }

  async _restoreCircuit() {
    if (!this.redis || !this.redis.isReady) return;
    const raw = await this.redis.get(REDIS_CIRCUIT_KEY);
    const openUntil = parseInt(raw, 10);
    if (openUntil > Date.now()) {
      this._openUntil = openUntil;
      this._lastError = 'Restored open circuit from Redis';
      console.warn('[NSESession] Circuit restored from Redis until ' + new Date(openUntil).toISOString());
    }
  }

  headers(ua) {
    return {
      ...BASE_HEADERS,
      'User-Agent': ua || randomUA(),
      'Cookie':     this.cookie || '',
    };
  }

  async get(url, timeoutMs) {
    timeoutMs = timeoutMs || 12000;

    // Fast-fail while the breaker is open. Callers should show "unavailable"
    // instead of holding HTTP requests for 12-40s.
    if (this._circuitOpen()) {
      return {
        ok: false,
        circuitOpen: true,
        retryAt: this._openUntil,
        error: `NSE temporarily unavailable — retry in ${Math.ceil((this._openUntil - Date.now()) / 60000)} min`,
      };
    }

    if (!this.cookie || Date.now() - this.cookieAt > COOKIE_MAX_AGE) {
      await this._refresh();
    }

    if (this._circuitOpen()) {
      return {
        ok: false,
        circuitOpen: true,
        retryAt: this._openUntil,
        error: this._lastError || 'NSE temporarily unavailable',
      };
    }

    if (!this.cookie) {
      this._openCircuit('No NSE session cookie (homepage blocked)');
      return { ok: false, circuitOpen: true, retryAt: this._openUntil, error: 'NSE unavailable: no session' };
    }

    try {
      const resp = await axios.get(url, { headers: this.headers(), timeout: timeoutMs });
      this._closeCircuit();
      return { ok: true, data: resp.data };
    } catch (e) {
      const status = e.response && e.response.status;
      if (status === 401 || status === 403) {
        await this._refresh();
        if (!this.cookie) {
          this._openCircuit('NSE blocked after session refresh');
          return { ok: false, circuitOpen: true, retryAt: this._openUntil, error: 'NSE blocked' };
        }
        try {
          const resp2 = await axios.get(url, { headers: this.headers(), timeout: timeoutMs });
          this._closeCircuit();
          return { ok: true, data: resp2.data };
        } catch (e2) {
          const s2 = e2.response && e2.response.status;
          this._openCircuit('NSE blocked (' + (s2 || e2.message) + ')');
          return { ok: false, circuitOpen: true, retryAt: this._openUntil, error: 'NSE blocked (' + (s2 || e2.message) + ')' };
        }
      }

      this._failures++;
      if (this._failures >= 2) this._openCircuit(e.message);
      return { ok: false, error: e.message, circuitOpen: this._circuitOpen() };
    }
  }

  _scheduleRefresh(delayMs) {
    if (this._timer) clearTimeout(this._timer);
    var self = this;
    this._timer = setTimeout(function() {
      self._refresh().then(function() {
        self._scheduleRefresh(REFRESH_INTERVAL);
      });
    }, delayMs == null ? REFRESH_INTERVAL : delayMs);
  }

  // All callers share one in-flight refresh. Without this, a second request
  // during a refresh saw no cookie and opened the circuit on a healthy session.
  _refresh() {
    if (this._circuitOpen()) return Promise.resolve(false);
    if (this._refreshPromise) return this._refreshPromise;

    this._refreshPromise = this._doRefresh()
      .catch(() => false)
      .finally(() => { this._refreshPromise = null; });
    return this._refreshPromise;
  }

  async _doRefresh() {
    if (this.redis && this.redis.isReady) {
      try {
        var cached = await this.redis.get(REDIS_SESSION_KEY);
        if (cached) {
          var parsed = JSON.parse(cached);
          var age = Date.now() - (parsed.at || 0);
          if (age < COOKIE_MAX_AGE) {
            this.cookie   = parsed.cookie;
            this.cookieAt = parsed.at;
            this._closeCircuit();
            console.log('[NSESession] Using cached session cookie ✓');
            return true;
          }
        }
      } catch (_) {}
    }

    // Two attempts maximum. The old 0s/5s/15s/45s ladder could hold a request
    // for ~113s on Render, where NSE blocks the datacenter IP outright.
    var DELAYS = [0, 3000];
    for (var i = 0; i < DELAYS.length; i++) {
      if (DELAYS[i] > 0) {
        await new Promise(function(r) { setTimeout(r, DELAYS[i]); });
      }
      var ua = randomUA();
      try {
        var resp = await axios.get('https://www.nseindia.com/', {
          headers: { ...BASE_HEADERS, 'User-Agent': ua },
          timeout: REFRESH_TIMEOUT_MS,
        });
        var cookies = resp.headers['set-cookie'];
        if (cookies && cookies.length) {
          this.cookie   = cookies.map(function(c) { return c.split(';')[0]; }).join('; ');
          this.cookieAt = Date.now();
          if (this.redis && this.redis.isReady) {
            var payload = JSON.stringify({ cookie: this.cookie, at: this.cookieAt });
            await this.redis.setEx(REDIS_SESSION_KEY, 35 * 60, payload).catch(function() {});
          }
          console.log('[NSESession] Session refreshed ✓ (attempt ' + (i + 1) + ')');
          this._closeCircuit();
          return true;
        }
      } catch (e) {
        var status = e.response && e.response.status;
        if (status === 403 || status === 429) {
          this._openCircuit('NSE homepage blocked (HTTP ' + status + ')');
          break;
        }
        if (i === DELAYS.length - 1) {
          this._openCircuit(e.message);
        } else {
          console.warn('[NSESession] Attempt ' + (i + 1) + ' failed: ' + e.message);
        }
      }
    }
    return false;
  }
}

module.exports = new NseSessionManager();
