// ── jobHealth (Phase 6 obs) ──────────────────────────────────────────────────
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const jobHealth = require('../src/services/jobHealth');

const NOW = Date.UTC(2026, 11, 16, 12, 0, 0);

describe('jobHealth.evaluate', () => {
  test('fresh when inside the threshold', () => {
    const r = jobHealth.evaluate(NOW - 60000, 30 * 60000, NOW);
    assert.equal(r.state, 'fresh');
    assert.equal(r.stale, false);
    assert.equal(r.ageMs, 60000);
  });

  test('stale when past the threshold', () => {
    const r = jobHealth.evaluate(NOW - 31 * 60000, 30 * 60000, NOW);
    assert.equal(r.state, 'stale');
    assert.equal(r.stale, true);
  });

  test('never is distinct from stale', () => {
    const r = jobHealth.evaluate(null, 30 * 60000, NOW);
    assert.equal(r.state, 'never');
    assert.equal(r.ageMs, null);
    assert.equal(r.stale, true);
  });

  test('a clock-skewed future timestamp is zero age, not negative', () => {
    const r = jobHealth.evaluate(NOW + 5000, 30 * 60000, NOW);
    assert.equal(r.ageMs, 0);
    assert.equal(r.state, 'fresh');
  });
});

describe('jobHealth.summarize', () => {
  test('flags stale and never jobs by name', () => {
    const { jobs, warnings } = jobHealth.summarize({
      scanner: { lastAt: NOW - 5 * 60000, matches: 42 },
      rankings: { lastAt: NOW - 10 * 60 * 60000, runId: 'run_1' },
      barSync: { lastAt: null },
    }, { now: NOW });

    assert.deepEqual(warnings.sort(), ['barSync_never', 'rankings_stale']);
    assert.equal(jobs.scanner.state, 'fresh');
    assert.equal(jobs.scanner.matches, 42);        // extras preserved
    assert.equal(jobs.rankings.stale, true);
    assert.equal(jobs.rankings.runId, 'run_1');
    assert.equal(jobs.barSync.state, 'never');
  });

  test('a job without a configured threshold never warns', () => {
    const { jobs, warnings } = jobHealth.summarize(
      { custom: { lastAt: NOW - 999 * 24 * 3600000 } },
      { thresholds: {}, now: NOW }
    );
    assert.deepEqual(warnings, []);
    assert.equal(jobs.custom.state, 'fresh');
    assert.equal(jobs.custom.maxAgeMs, null);
  });

  test('thresholds are overridable per job', () => {
    const { jobs, warnings } = jobHealth.summarize(
      { scanner: { lastAt: NOW - 10 * 60000 } },
      { thresholds: { scanner: 5 * 60000 }, now: NOW }
    );
    assert.equal(jobs.scanner.state, 'stale');
    assert.deepEqual(warnings, ['scanner_stale']);
  });

  test('empty input is safe', () => {
    const { jobs, warnings } = jobHealth.summarize({}, { now: NOW });
    assert.deepEqual(jobs, {});
    assert.deepEqual(warnings, []);
  });

  test('default thresholds are sane', () => {
    assert.equal(jobHealth.DEFAULT_THRESHOLDS.scanner, 30 * 60000);
    assert.equal(jobHealth.DEFAULT_THRESHOLDS.rankings, 8 * 3600000);
    assert.equal(jobHealth.DEFAULT_THRESHOLDS.barSync, 2 * 86400000);
  });
});
