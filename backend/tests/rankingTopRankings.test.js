// ---------------------------------------------------------------------------
// getTopRankings ordering
//
// Production regression: node-redis ZRANGEBYSCORE silently ignores the REV
// option, so the old call returned the LOWEST-scoring accepted rows first.
// These tests pin the descending ZRANGE + minScore filter used by the API.
// ---------------------------------------------------------------------------

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const RankingOrchestrator = require('../src/services/rankingOrchestrator');

function makeOrchestrator({ members, records = {} }) {
  const calls = [];
  const orch = Object.create(RankingOrchestrator.prototype);
  orch.redis = {
    isReady: true,
    async zRangeWithScores(key, start, stop, options) {
      calls.push({ key, start, stop, options });
      return members;
    },
    async get(key) {
      const match = /^stock:(.+):consensus$/.exec(key);
      const record = match && records[match[1]];
      return record ? JSON.stringify(record) : null;
    },
  };
  return { orch, calls };
}

describe('getTopRankings', () => {
  test('reads descending ZRANGE and keeps highest scores first', async () => {
    const { orch, calls } = makeOrchestrator({
      members: [
        { value: 'HIGH', score: 85 },
        { value: 'MID', score: 70 },
        { value: 'GONE', score: 95 },
      ],
      records: {
        HIGH: { ticker: 'HIGH', tier: 'B', consensusScore: 85 },
        MID: { ticker: 'MID', tier: 'C', consensusScore: 70 },
      },
    });

    const rows = await orch.getTopRankings({ limit: 3 });

    assert.deepEqual(rows.map(r => r.ticker), ['HIGH', 'MID']);
    assert.deepEqual(calls, [{
      key: 'rankings:all', start: 0, stop: 2, options: { REV: true },
    }]);
  });

  test('filters rows below minScore', async () => {
    const { orch } = makeOrchestrator({
      members: [
        { value: 'HIGH', score: 85 },
        { value: 'MID', score: 70 },
      ],
      records: {
        HIGH: { ticker: 'HIGH' },
        MID: { ticker: 'MID' },
      },
    });

    const rows = await orch.getTopRankings({ limit: 2, minScore: 80 });
    assert.deepEqual(rows.map(r => r.ticker), ['HIGH']);
  });

  test('uses the tier set and offset stop for small limits', async () => {
    const { orch, calls } = makeOrchestrator({
      members: [{ value: 'PIIND', score: 81 }],
      records: { PIIND: { ticker: 'PIIND', tier: 'A' } },
    });

    const rows = await orch.getTopRankings({ tier: 'A', limit: 2 });
    assert.deepEqual(rows.map(r => r.ticker), ['PIIND']);
    assert.deepEqual(calls[0], {
      key: 'rankings:tier:A', start: 0, stop: 1, options: { REV: true },
    });
  });

  test('WAIT tier returns rejected rows tagged WAIT', async () => {
    const orch = Object.create(RankingOrchestrator.prototype);
    orch.redis = {
      isReady: true,
      async hGetAll() {
        return {
          SPLIT: JSON.stringify({
            ticker: 'SPLIT', consensusScore: null, direction: null,
            rejectReason: 'direction_gate', signal: 'WAIT', signalWhy: 'WAIT: direction_gate',
          }),
          LOW: JSON.stringify({
            ticker: 'LOW', consensusScore: 40, direction: 'long',
            rejectReason: 'score_below_cutoff', signal: 'WAIT',
            signalWhy: 'WAIT: consensus 40 below cutoff',
          }),
        };
      },
    };

    const rows = await orch.getTopRankings({ tier: 'WAIT', limit: 10 });
    assert.deepEqual(rows.map(r => r.ticker), ['LOW', 'SPLIT']);
    assert.ok(rows.every(r => r.signal === 'WAIT' && r.rejected === true));
    assert.match(rows[0].signalWhy, /^WAIT:/);
  });

  test('getStockConsensus falls back to the rejected snapshot', async () => {
    const orch = Object.create(RankingOrchestrator.prototype);
    orch.redis = {
      isReady: true,
      async get(key) {
        if (key === 'stock:LOW:consensus') return null;
        if (key === 'stock:LOW:rejected') {
          return JSON.stringify({ ticker: 'LOW', tier: 'REJECT', signal: 'WAIT', signalWhy: 'WAIT: low score' });
        }
        return null;
      },
    };

    const row = await orch.getStockConsensus('LOW');
    assert.equal(row.tier, 'REJECT');
    assert.equal(row.signal, 'WAIT');
  });
});
