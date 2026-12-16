-- 017_fundamentals_cache.sql — cached Screener + Yahoo fundamentals snapshots
--
-- One row per symbol. `data` is the normalized JSON snapshot produced by
-- screenerParser + Yahoo enrichment; `fetched_at` is when the company page was
-- actually fetched (not when the row was read). Missing metrics stay null
-- inside `data`; no zero-filling. Idempotent: safe to re-run on every startup.

CREATE TABLE IF NOT EXISTS stock_fundamentals (
  symbol      TEXT        PRIMARY KEY,
  data        JSONB       NOT NULL,
  source      TEXT        NOT NULL DEFAULT 'screener.in',
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_fundamentals_fetched_at
  ON stock_fundamentals (fetched_at DESC);
