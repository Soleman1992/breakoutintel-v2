-- 019_stock_observations.sql — manual stock observation list
--
-- Stocks are added manually (from any scanner match or any NSE symbol).
-- Entry price and previous close are captured at add time. Each observation
-- is tracked for up to 30 days (15-day primary window); removed or expired
-- rows drop out of the active list. A partial unique index keeps one active
-- observation per symbol while still allowing re-adds after removal/expiry.
-- Idempotent: safe to re-run on every startup.

CREATE TABLE IF NOT EXISTS stock_observations (
  id               BIGSERIAL     PRIMARY KEY,
  symbol           TEXT          NOT NULL,
  name             TEXT,
  sector           TEXT,
  source           TEXT          NOT NULL DEFAULT 'manual',
  source_label     TEXT,
  note             TEXT,
  added_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  entry_date       DATE          NOT NULL,
  entry_price      NUMERIC(18,4) NOT NULL,
  prev_close       NUMERIC(18,4),
  entry_change_pct NUMERIC(10,3),
  price_source     TEXT          NOT NULL DEFAULT 'bar',
  tracking_days    INTEGER       NOT NULL DEFAULT 15,
  max_days         INTEGER       NOT NULL DEFAULT 30,
  expires_at       TIMESTAMPTZ   NOT NULL,
  removed_at       TIMESTAMPTZ,
  created_at       TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stock_observations_expires
  ON stock_observations (expires_at DESC)
  WHERE removed_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_observations_active_symbol
  ON stock_observations (symbol)
  WHERE removed_at IS NULL;
