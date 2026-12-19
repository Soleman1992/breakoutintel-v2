/**
 * Observations routes — manual stock observation tracker.
 *
 * GET    /observations                  active observations + returns summary
 * GET    /observations?refresh=1        refresh latest bars from Yahoo first
 * GET    /observations/symbols?q=       universe symbol suggestions for manual add
 * POST   /observations                  add { symbol, name?, sector?, source?, sourceLabel?, note? }
 * POST   /observations/refresh          same as GET ?refresh=1
 * DELETE /observations/:id              remove one observation early
 *
 * All responses are { ok, data } / { ok: false, error }. Missing database
 * maps to 503; invalid symbol to 400; no price data to 422.
 */

'use strict';

const express = require('express');

function statusFor(e) {
  if (!e) return 500;
  if (e.code === 'NO_DB') return 503;
  if (e.code === 'BAD_SYMBOL' || e.code === 'BAD_ID') return 400;
  if (e.code === 'NO_PRICE') return 422;
  return 500;
}

module.exports = function observationsRoutes(service) {
  const router = express.Router();

  router.get('/symbols', async (req, res) => {
    try {
      const items = await service.searchSymbols(req.query.q, 8);
      res.json({ ok: true, data: { items } });
    } catch (e) {
      res.status(statusFor(e)).json({ ok: false, error: e.message });
    }
  });

  router.get('/', async (req, res) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      res.json({ ok: true, data: await service.list({ refresh }) });
    } catch (e) {
      res.status(statusFor(e)).json({ ok: false, error: e.message });
    }
  });

  router.post('/', async (req, res) => {
    try {
      const out = await service.add(req.body || {});
      res.json({ ok: true, data: out });
    } catch (e) {
      res.status(statusFor(e)).json({ ok: false, error: e.message });
    }
  });

  router.post('/refresh', async (req, res) => {
    try {
      res.json({ ok: true, data: await service.list({ refresh: true }) });
    } catch (e) {
      res.status(statusFor(e)).json({ ok: false, error: e.message });
    }
  });

  router.delete('/:id', async (req, res) => {
    try {
      const out = await service.remove(req.params.id);
      if (!out) return res.status(404).json({ ok: false, error: 'Observation not found or already removed' });
      res.json({ ok: true, data: out });
    } catch (e) {
      res.status(statusFor(e)).json({ ok: false, error: e.message });
    }
  });

  return router;
};
