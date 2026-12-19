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
router.get('/:id/export', async (req, res) => {
  try {
    const id = req.params.id;
    const def = scannerDirectory.getDefinition(id);
    if (!def) return res.status(404).json({ok:false,error:'unknown scanner'});
    const scanner = await scannerDirectory.runScanner(id, { refresh: false });
    const {scanner, universe, matches, excluded, dataGaps, insufficientSamples,
           coverage, framework, disclaimer} = scanner;
    const format = (req.query.format||'csv').toLowerCase();
    const rows = [];
    matches.forEach(m => {
      const info = {
        symbol: m.symbol,
        yahooSymbol: m.yahooSymbol,
        name: m.name,
        sector: m.sector,
        industry: m.industry,
        passCount: m.passCount,
        totalCount: m.totalCount,
        criteria: m.criteria.map(c=>({key:c.key,status:c.status,actual:c.actual}))
      };
      rows.push(info);
    });
    if (format==='json') {
      res.json({ok:true, scanner:id, exportedAt:new Date().toISOString(), rows});
    } else {
      const header = 'symbol,yahooSymbol,name,sector,industry,passCount,totalCount';
      const csvLines = [header];
      rows.forEach(r=>csvLines.push(
        `${r.symbol},${r.yahooSymbol},${r.name},${r.sector||''},${r.industry||''},${r.passCount},${r.totalCount}`
      ));
      res.type('text/csv').send(csvLines.join('\n'));
    }
  } catch (e) {
    console.error('/export error',e);
    res.status(500).json({ok:false,error:e.message});
  }
});

  return router;
};
