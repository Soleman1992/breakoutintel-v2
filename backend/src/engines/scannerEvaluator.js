/**
 * scannerEvaluator.js — tri-state evaluation of a scanner definition.
 *
 * Status contract:
 *   matched           all criteria true
 *   not_matched       at least one criterion false (regardless of any nulls)
 *   insufficient_data no criterion false, at least one criterion lacks inputs
 *
 * Missing data is never coerced to true or false.
 */

'use strict';

function sanitizeActual(value) {
  if (value === Infinity) return 'Infinity';
  if (value === -Infinity) return '-Infinity';
  if (typeof value === 'number' && Number.isNaN(value)) return null;
  return value === undefined ? null : value;
}

function evaluateDefinition(definition, facts) {
  const criteria = [];
  for (const c of definition.criteria || []) {
    let pass;
    try {
      pass = c.pass(facts || {});
    } catch (e) {
      pass = undefined;
    }
    let actual = null;
    try {
      actual = c.actual ? sanitizeActual(c.actual(facts || {})) : null;
    } catch (e) {
      actual = null;
    }
    let detail = null;
    if (typeof c.detail === 'function') {
      try {
        detail = c.detail(facts || {});
      } catch (e) {
        detail = null;
      }
    }
    const status = pass === true ? 'pass' : pass === false ? 'fail' : 'missing';
    const item = {
      key: c.key,
      label: c.label,
      expected: c.expected,
      actual,
      status,
    };
    if (detail !== null) item.detail = detail;
    criteria.push(item);
  }

  const passCount = criteria.filter(c => c.status === 'pass').length;
  const failCount = criteria.filter(c => c.status === 'fail').length;
  const missingCount = criteria.filter(c => c.status === 'missing').length;
  let status;
  if (failCount > 0) status = 'not_matched';
  else if (missingCount > 0) status = 'insufficient_data';
  else status = 'matched';

  return {
    scannerId: definition.id,
    code: definition.code,
    name: definition.name,
    category: definition.category,
    status,
    matched: status === 'matched' ? true : status === 'not_matched' ? false : null,
    passCount,
    failCount,
    missingCount,
    totalCount: criteria.length,
    criteria,
    missingInputs: criteria.filter(c => c.status === 'missing').map(c => c.label),
  };
}

module.exports = {
  evaluateDefinition,
  sanitizeActual,
};
