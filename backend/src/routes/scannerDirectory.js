/**
 * Scanner Directory routes — public read-only research endpoints.
 *
 * GET /scanner-directory              directory metadata + cache/bar coverage
 * GET /scanner-directory/summary      matched/insufficient counts for all 29
 * GET /scanner-directory/:id          full result for one scanner
 * GET /scanner-directory/:id/results  alias of :id
 *
 * Evaluation reads cached fundamentals / stored bars only. `?refresh=1` on
 * swing endpoints refreshes bar facts and the benchmark from upstream.
 */

'use strict';

const express = require('express');
const { DEFINITIONS_BY_ID } = require('../engines/scannerDirectory');

module.exports = function scannerDirectoryRoutes(scannerDirectory) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    try {
      res.json({ ok: true, data: await scannerDirectory.listDirectory() });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  router.get('/summary', async (req, res) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      res.json({ ok: true, data: await scannerDirectory.runSummaries({ refresh }) });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  });

  const runOne = async (req, res) => {
    const id = String(req.params.id || '').trim().toLowerCase();
    if (!DEFINITIONS_BY_ID[id]) {
      return res.status(404).json({ ok: false, error: 'Unknown scanner id' });
    }
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const withFramework = req.query.framework === '1' || req.query.framework === 'true';
      const out = await scannerDirectory.runScanner(id, { refresh, withFramework });
      if (!out) return res.status(404).json({ ok: false, error: 'Unknown scanner id' });
      res.json({ ok: true, data: out });
    } catch (e) {
      res.status(500).json({ ok: false, error: e.message });
    }
  };

  router.get('/:id', runOne);
  router.get('/:id/results', runOne);

  return router;
};
