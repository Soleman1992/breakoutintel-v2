/**
 * jobHealth.js — Phase 6: shared freshness maths for /health and /jobs/status.
 *
 * Pure functions only. "never" is distinct from "stale": a job that has not run
 * yet is not the same as a job that ran and then went quiet, and an operator
 * needs to tell those apart without guessing.
 */

'use strict';

const DEFAULT_THRESHOLDS = {
  scanner: 30 * 60 * 1000,      // 30 minutes
  rankings: 8 * 60 * 60 * 1000, // 8 hours (several scans per session)
  barSync: 2 * 24 * 60 * 60 * 1000, // 2 days (weekend tolerance)
};

function evaluate(lastAt, maxAgeMs, now = Date.now()) {
  if (!Number.isFinite(lastAt)) {
    return { state: 'never', ageMs: null, stale: true, maxAgeMs };
  }
  const ageMs = Math.max(0, now - lastAt);
  const stale = ageMs > maxAgeMs;
  return { state: stale ? 'stale' : 'fresh', ageMs, stale, maxAgeMs };
}

/**
 * @param {object} jobs — { name: { lastAt: epochMs|null, ...extras } }
 * @param {object} [opts] — { thresholds, now }
 * @returns {{ jobs: object, warnings: string[] }}
 */
function summarize(jobs = {}, { thresholds = DEFAULT_THRESHOLDS, now = Date.now() } = {}) {
  const out = {};
  const warnings = [];

  for (const [name, job] of Object.entries(jobs)) {
    const lastAt = Number.isFinite(job?.lastAt) ? job.lastAt : null;
    const maxAgeMs = thresholds[name];

    const freshness = maxAgeMs != null
      ? evaluate(lastAt, maxAgeMs, now)
      : { state: lastAt == null ? 'never' : 'fresh', ageMs: lastAt == null ? null : Math.max(0, now - lastAt), stale: false, maxAgeMs: null };

    out[name] = { ...job, lastAt, ...freshness };
    if (freshness.stale) warnings.push(`${name}_${freshness.state}`);
  }

  return { jobs: out, warnings };
}

module.exports = { DEFAULT_THRESHOLDS, evaluate, summarize };
