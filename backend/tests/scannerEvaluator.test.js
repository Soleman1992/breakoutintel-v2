'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateDefinition, sanitizeActual } = require('../src/engines/scannerEvaluator');
const {
  DEFINITIONS,
  DEFINITIONS_BY_ID,
  DATA_DISCLAIMER,
  MAGIC_EXCLUDED_SECTORS,
} = require('../src/engines/scannerDirectory');

const FUNDAMENTAL_IDS = [
  'qglp-core', 'consistent-compounder', 'earnings-acceleration', 'lynch-garp',
  'operating-leverage-inflection', 'smile-screen', 'under-owned-gem',
  'contrarian-turnaround', 'graham-deep-value', 'buffett-moat-proxy',
  'damani-patient-value', 'dividend-compounders', 'piotroski-f-score',
  'magic-formula', 'gross-profitability', 'promoter-conviction',
  'institutional-discovery', 'capital-light-compounders',
  'consistent-quarterly-growth', 'red-flag-eliminator',
];
const SWING_IDS = [
  'minervini-trend-template', 'oneil-breakout', 'darvas-box-breakout',
  'weinstein-stage2-entry', 'vcp-contraction', 'rsi2-pullback',
  'relative-strength-leaders', 'volume-surge-delivery', 'cup-handle',
];

function def(criteria) {
  return { id: 'test', code: 'T1', name: 'Test', category: 'swing', criteria };
}

describe('scannerEvaluator tri-state contract', () => {
  test('matched only when every criterion passes', () => {
    const ev = evaluateDefinition(def([
      { key: 'a', label: 'A', expected: 'a', actual: () => 1, pass: () => true },
      { key: 'b', label: 'B', expected: 'b', actual: () => 2, pass: () => true },
    ]), {});
    assert.equal(ev.status, 'matched');
    assert.equal(ev.matched, true);
    assert.equal(ev.passCount, 2);
    assert.equal(ev.failCount, 0);
    assert.equal(ev.missingCount, 0);
  });

  test('any false means not_matched even when other criteria are missing', () => {
    const ev = evaluateDefinition(def([
      { key: 'a', label: 'A', expected: 'a', actual: () => 1, pass: () => false },
      { key: 'b', label: 'B', expected: 'b', actual: () => 2, pass: () => null },
      { key: 'c', label: 'C', expected: 'c', actual: () => 3, pass: () => true },
    ]), {});
    assert.equal(ev.status, 'not_matched');
    assert.equal(ev.matched, false);
    assert.equal(ev.passCount, 1);
    assert.equal(ev.failCount, 1);
    assert.equal(ev.missingCount, 1);
    assert.deepEqual(ev.missingInputs, ['B']);
  });

  test('null results without any false mean insufficient_data and matched is null', () => {
    const ev = evaluateDefinition(def([
      { key: 'a', label: 'A', expected: 'a', actual: () => 1, pass: () => true },
      { key: 'b', label: 'B', expected: 'b', actual: () => null, pass: () => null },
    ]), {});
    assert.equal(ev.status, 'insufficient_data');
    assert.equal(ev.matched, null);
    assert.equal(ev.passCount, 1);
    assert.equal(ev.failCount, 0);
    assert.equal(ev.missingCount, 1);
    assert.deepEqual(ev.missingInputs, ['B']);
  });

  test('an exception or non-boolean truthy value in pass is missing, never a pass', () => {
    const ev = evaluateDefinition(def([
      { key: 'throws', label: 'Throws', expected: 'x', actual: () => 1, pass: () => { throw new Error('boom'); } },
      { key: 'truthy', label: 'Truthy', expected: 'x', actual: () => 1, pass: () => 'yes' },
      { key: 'undef', label: 'Undef', expected: 'x', actual: () => 1, pass: () => undefined },
    ]), {});
    assert.equal(ev.status, 'insufficient_data');
    assert.equal(ev.passCount, 0);
    assert.equal(ev.failCount, 0);
    assert.equal(ev.missingCount, 3);
  });

  test('sanitizeActual handles Infinity, NaN and undefined without dropping the criterion', () => {
    assert.equal(sanitizeActual(Infinity), 'Infinity');
    assert.equal(sanitizeActual(-Infinity), '-Infinity');
    assert.equal(sanitizeActual(NaN), null);
    assert.equal(sanitizeActual(undefined), null);
    assert.equal(sanitizeActual(0), 0);
    const ev = evaluateDefinition(def([
      { key: 'a', label: 'A', expected: 'a', actual: () => Infinity, pass: () => true },
      { key: 'b', label: 'B', expected: 'b', actual: () => { throw new Error('no actual'); }, pass: () => true },
      { key: 'c', label: 'C', expected: 'c', actual: () => 1, pass: () => true, detail: () => 'useful detail' },
      { key: 'd', label: 'D', expected: 'd', actual: () => 2, pass: () => true, detail: () => null },
    ]), {});
    assert.equal(ev.criteria[0].actual, 'Infinity');
    assert.equal(ev.criteria[1].actual, null);
    assert.equal(ev.criteria[2].detail, 'useful detail');
    assert.equal('detail' in ev.criteria[3], false);
    assert.equal(ev.status, 'matched');
  });

  test('definition metadata and counts are echoed in output', () => {
    const d = { ...def([{ key: 'k', label: 'K', expected: 'E', actual: () => 1, pass: () => true }]), code: 'S9' };
    const ev = evaluateDefinition(d, {});
    assert.equal(ev.scannerId, 'test');
    assert.equal(ev.code, 'S9');
    assert.equal(ev.name, 'Test');
    assert.equal(ev.category, 'swing');
    assert.equal(ev.totalCount, 1);
  });
});

describe('scannerDirectory definitions', () => {
  test('29 scanners: 20 fundamental and 9 swing, with expected IDs and sequential codes', () => {
    assert.equal(DEFINITIONS.length, 29);
    assert.deepEqual(DEFINITIONS.filter(d => d.category === 'fundamental').map(d => d.id), FUNDAMENTAL_IDS);
    assert.deepEqual(DEFINITIONS.filter(d => d.category === 'swing').map(d => d.id), SWING_IDS);
    assert.deepEqual(DEFINITIONS.filter(d => d.category === 'fundamental').map(d => d.code), Array.from({ length: 20 }, (_, i) => `L${i + 1}`));
    assert.deepEqual(DEFINITIONS.filter(d => d.category === 'swing').map(d => d.code), Array.from({ length: 9 }, (_, i) => `S${i + 1}`));
    assert.equal(Object.keys(DEFINITIONS_BY_ID).length, 29);
    for (const d of DEFINITIONS) assert.equal(DEFINITIONS_BY_ID[d.id], d);
  });

  test('every definition has complete metadata and executable criteria with unique keys', () => {
    for (const d of DEFINITIONS) {
      for (const field of ['id', 'code', 'name', 'category', 'source', 'horizon', 'summary', 'evidence', 'caveat', 'dataNotes']) {
        assert.equal(typeof d[field], 'string', `${d.id}.${field}`);
        assert.ok(d[field].length > 0, `${d.id}.${field} empty`);
      }
      assert.ok(Array.isArray(d.rules) && d.rules.length > 0, `${d.id}.rules`);
      assert.ok(Array.isArray(d.manualChecks) && d.manualChecks.length > 0, `${d.id}.manualChecks`);
      assert.ok(Array.isArray(d.criteria) && d.criteria.length > 0, `${d.id}.criteria`);
      const keys = new Set();
      for (const c of d.criteria) {
        assert.equal(typeof c.key, 'string', `${d.id} criterion key`);
        assert.equal(typeof c.label, 'string', `${d.id}.${c.key} label`);
        assert.equal(typeof c.expected, 'string', `${d.id}.${c.key} expected`);
        assert.equal(typeof c.pass, 'function', `${d.id}.${c.key} pass`);
        assert.equal(typeof c.actual, 'function', `${d.id}.${c.key} actual`);
        assert.equal(keys.has(c.key), false, `${d.id} duplicate criterion key ${c.key}`);
        keys.add(c.key);
      }
    }
    assert.match(DATA_DISCLAIMER, /not investment advice/i);
  });

  test('empty facts produce insufficient_data for all 29 scanners, never a false match or failure', () => {
    for (const d of DEFINITIONS) {
      const ev = evaluateDefinition(d, {});
      assert.equal(ev.status, 'insufficient_data', d.id);
      assert.equal(ev.matched, null, d.id);
      assert.equal(ev.passCount, 0, d.id);
      assert.equal(ev.failCount, 0, d.id);
      assert.equal(ev.missingCount, d.criteria.length, d.id);
      assert.equal(ev.totalCount, d.criteria.length, d.id);
    }
  });

  test('magic-formula alone excludes the five financial/utility sectors', () => {
    assert.deepEqual(MAGIC_EXCLUDED_SECTORS, ['Banking', 'NBFC', 'Housing Finance', 'Insurance', 'Power']);
    const withExclusions = DEFINITIONS.filter(d => Array.isArray(d.excludedSectors));
    assert.deepEqual(withExclusions.map(d => d.id), ['magic-formula']);
    assert.deepEqual(DEFINITIONS_BY_ID['magic-formula'].excludedSectors, MAGIC_EXCLUDED_SECTORS);
    assert.ok(DEFINITIONS_BY_ID['magic-formula'].rules.some(r => /Excludes Banking/.test(r)));
  });

  test('pledge-dependent scanners declare the missing-data caveat and pledgedPct criterion', () => {
    for (const id of ['smile-screen', 'promoter-conviction', 'red-flag-eliminator']) {
      const d = DEFINITIONS_BY_ID[id];
      assert.ok(d.criteria.some(c => c.key === 'pledgedPct'), id);
      assert.match(d.caveat, /[Pp]ledge/, id);
      assert.match(d.rules.join(' '), /Pledged percentage/, id);
    }
  });

  test('Minervini has seven explicit checks and the corrected moving-average caveat', () => {
    const d = DEFINITIONS_BY_ID['minervini-trend-template'];
    assert.equal(d.criteria.length, 7);
    assert.equal(d.rules.length, 6);
    assert.match(d.caveat, /seven explicit checks because the 50>150>200 moving-average stack is split into two conditions/);
    assert.match(d.caveat, /does not time entries or exits/);
  });

  test('volume-surge-delivery labels delivery as a manual follow-up, not an evaluated fact', () => {
    const d = DEFINITIONS_BY_ID['volume-surge-delivery'];
    assert.equal(d.criteria.length, 3);
    assert.equal(d.criteria.some(c => /delivery/i.test(c.key)), false);
    assert.match(d.caveat, /pending manual check/i);
    assert.match(d.manualChecks.join(' '), /Delivery confirmation pending manual check/);
  });

  test('cup-handle exposes seven explicit pattern checks and a manual breakout trigger', () => {
    const d = DEFINITIONS_BY_ID['cup-handle'];
    assert.equal(d.code, 'S9');
    assert.equal(d.category, 'swing');
    assert.deepEqual(d.criteria.map(c => c.key), [
      'cupDepth12to35', 'cupLengthAtLeast7Weeks', 'recoveryAbove60Pct',
      'within10PctCupHigh', 'handleLength5to10', 'handleDepthAtMost10Pct',
      'handleBelowCupHigh',
    ]);
    assert.match(d.caveat, /not required for a match/i);
    assert.match(d.caveat, /confirmed manually/i);
    assert.match(d.manualChecks.join(' '), /handle high/i);
  });

  test('bank-format and unavailable-history caveats stay attached to affected scanners', () => {
    const compounder = DEFINITIONS_BY_ID['consistent-compounder'];
    assert.match(compounder.dataNotes, /stays unknown when the row is absent \(for example, some banks\)/);
    const piotroski = DEFINITIONS_BY_ID['piotroski-f-score'];
    assert.match(piotroski.caveat, /current ratio/i);
    const rsi = DEFINITIONS_BY_ID['rsi2-pullback'];
    assert.match(rsi.dataNotes, /Wilder/);
    assert.match(rsi.caveat, /no stop or exit rule evaluated/i);
  });
});
