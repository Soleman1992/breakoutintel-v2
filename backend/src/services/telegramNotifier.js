/**
 * telegramNotifier.js — Phase 5: daily signal digest
 *
 * Opt-in: TELEGRAM_ENABLED must be exactly "true", plus TELEGRAM_BOT_TOKEN and
 * TELEGRAM_CHAT_ID. Triggered by POST /cron/telegram (Bearer CRON_SECRET), so
 * it works on Render's free tier where in-process timers sleep.
 *
 * Safety:
 *   - The bot token is part of the Telegram API URL. It is NEVER logged, never
 *     returned in API responses, and axios errors are replaced with a status
 *     code so a failed request cannot leak the URL.
 *   - Deduped per IST calendar day (Redis when available, in-memory otherwise).
 *   - No accepted signals => no message. An empty digest would be fabricated
 *     activity, not a real one.
 */

'use strict';

const axios = require('axios');

const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const DEDUPE_TTL_SECONDS = 2 * 86400;
const API_TIMEOUT_MS = 10000;

function enabled() {
  return String(process.env.TELEGRAM_ENABLED || '').toLowerCase() === 'true';
}

function configStatus() {
  return {
    enabled: enabled(),
    hasToken: !!process.env.TELEGRAM_BOT_TOKEN,
    hasChatId: !!process.env.TELEGRAM_CHAT_ID,
    configured: !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
  };
}

function topN() {
  const n = parseInt(process.env.TELEGRAM_TOP_N || '10', 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 25) : 10;
}

function istDate(now = Date.now()) {
  return new Date(now + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/**
 * Normalise Redis records (camelCase) and latest_rankings rows (snake_case)
 * into one digest shape.
 */
function normalizeTopSignals(rows, limit = topN()) {
  return (rows || [])
    .map(r => ({
      ticker:    r.ticker || r.symbol || null,
      tier:      r.tier || null,
      score:     r.consensusScore != null ? Number(r.consensusScore)
               : r.consensus_score != null ? Number(r.consensus_score) : null,
      price:     r.lastPrice != null ? Number(r.lastPrice)
               : r.last_price != null ? Number(r.last_price) : null,
      direction: r.direction || null,
      category:  r.category || null,
    }))
    .filter(r => r.ticker && (r.tier === 'S' || r.tier === 'A'))
    .slice(0, limit);
}

/**
 * Build the HTML digest. Returns null when there is nothing real to send.
 *
 * @param {object} p
 * @param {Array}  p.signals — normalized (ticker/tier/score/price/direction)
 * @param {object} [p.meta]  — { accepted, universeSize, runId } (optional)
 * @param {string} [p.date]  — IST date YYYY-MM-DD
 */
function buildDigest({ signals, meta = null, date = istDate() }) {
  const list = (signals || []).filter(s => s && s.ticker && (s.tier === 'S' || s.tier === 'A'));
  if (!list.length) return null;

  const byTier = { S: [], A: [] };
  for (const s of list) byTier[s.tier].push(s);

  const lines = [
    '<b>BreakoutIntel — daily signal digest</b>',
    `<i>${escapeHtml(date)} · NSE</i>`,
    '',
  ];

  for (const tier of ['S', 'A']) {
    const group = byTier[tier];
    if (!group.length) continue;
    lines.push(`<b>Tier ${tier} (${group.length})</b>`);
    group.forEach((s, i) => {
      const price = s.price != null && Number.isFinite(s.price) ? ` · ₹${s.price.toFixed(2)}` : '';
      const score = s.score != null && Number.isFinite(s.score) ? ` · score ${s.score}` : '';
      const dir   = s.direction ? ` · ${escapeHtml(s.direction)}` : '';
      lines.push(`${i + 1}. ${escapeHtml(s.ticker)}${score}${price}${dir}`);
    });
    lines.push('');
  }

  if (meta) {
    const bits = [];
    if (meta.accepted != null) bits.push(`${meta.accepted} accepted`);
    if (meta.universeSize != null) bits.push(`${meta.universeSize} evaluated`);
    if (bits.length) lines.push(`<i>${bits.join(' · ')}</i>`);
  }
  lines.push('<i>Not investment advice.</i>');

  return lines.join('\n');
}

async function sendMessage(text) {
  const token  = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) throw new Error('Telegram is not configured');

  try {
    const res = await axios.post(
      `https://api.telegram.org/bot${token}/sendMessage`,
      { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true },
      { timeout: API_TIMEOUT_MS }
    );
    return { messageId: res.data?.result?.message_id ?? null };
  } catch (e) {
    // Never surface e.message: axios includes the URL, which contains the token.
    const status = e.response?.status;
    throw new Error(status ? `Telegram API HTTP ${status}` : 'Telegram API request failed');
  }
}

async function _fetchSignals({ rankingOrch, db, limit }) {
  let rows = [];
  let meta = null;

  if (rankingOrch) {
    try {
      rows = await rankingOrch.getTopRankings({ limit });
      const status = await rankingOrch.getStatus();
      if (status?.lastRun) {
        meta = {
          accepted: status.lastRun.accepted ?? null,
          universeSize: status.lastRun.evaluated ?? status.lastRun.totalProcessed ?? null,
          runId: status.lastRun.runId || null,
        };
      }
    } catch (_) { /* fall through to DB */ }
  }

  if ((!rows || !rows.length) && db) {
    try {
      const res = await db.query(
        `SELECT ticker, tier, consensus_score, last_price, direction, category
           FROM latest_rankings
          WHERE tier IN ('S','A')
          ORDER BY consensus_score DESC
          LIMIT $1`,
        [limit]
      );
      rows = res.rows;
    } catch (e) {
      if (e.code !== '42P01') console.warn('[Telegram] DB signal lookup failed:', e.code || 'error');
    }

    if (!meta) {
      try {
        const run = await db.query(
          `SELECT run_id, universe_size, accepted, completed_at
             FROM scan_runs
            ORDER BY completed_at DESC
            LIMIT 1`
        );
        if (run.rows[0]) {
          meta = {
            accepted: run.rows[0].accepted,
            universeSize: run.rows[0].universe_size,
            runId: run.rows[0].run_id,
          };
        }
      } catch (_) { /* optional metadata */ }
    }
  }

  return { rows, meta };
}

/**
 * Send the daily digest unless already sent today (or forced).
 * Returns a status object safe to expose via HTTP (no token, no chat id).
 */
async function sendDailyDigest({ rankingOrch = null, db = null, force = false } = {}) {
  const cfg = configStatus();
  if (!cfg.enabled)   return { sent: false, skipped: true, reason: 'disabled' };
  if (!cfg.configured) return { sent: false, skipped: true, reason: 'not_configured' };

  const date = istDate();
  const key  = `telegram:digest:${date}`;
  const redis = rankingOrch?.redis?.isReady ? rankingOrch.redis : null;

  if (!force) {
    if (redis) {
      try {
        const seen = await redis.get(key);
        if (seen) return { sent: false, skipped: true, reason: 'already_sent', date };
      } catch (_) { /* dedupe is best-effort */ }
    } else if (sendDailyDigest._lastDate === date) {
      return { sent: false, skipped: true, reason: 'already_sent', date, dedupe: 'memory' };
    }
  }

  const limit = topN();
  const { rows, meta } = await _fetchSignals({ rankingOrch, db, limit });
  const signals = normalizeTopSignals(rows, limit);
  const text = buildDigest({ signals, meta, date });
  if (!text) {
    return { sent: false, skipped: true, reason: 'no_signals', date };
  }

  const { messageId } = await sendMessage(text);

  sendDailyDigest._lastDate = date;
  if (redis) {
    try { await redis.set(key, '1', { EX: DEDUPE_TTL_SECONDS }); } catch (_) { /* non-fatal */ }
  }

  return { sent: true, date, messageId, signals: signals.length, tiers: {
    S: signals.filter(s => s.tier === 'S').length,
    A: signals.filter(s => s.tier === 'A').length,
  } };
}

module.exports = {
  enabled,
  configStatus,
  istDate,
  escapeHtml,
  normalizeTopSignals,
  buildDigest,
  sendMessage,
  sendDailyDigest,
  topN,
};
