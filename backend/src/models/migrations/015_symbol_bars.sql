-- 015_symbol_bars.sql — local OHLCV store
--
-- Source of truth for daily bars after a one-time backfill. Yahoo Finance is
-- still the upstream source, but reads become DB-first so a scan does not
-- depend on 1,000 live Yahoo calls (and a Yahoo outage degrades freshness
-- instead of blanking the consensus engine).
--
-- Symbol is stored WITHOUT the Yahoo suffix (RELIANCE, not RELIANCE.NS).
-- trade_date is the IST trading date derived from the bar timestamp.
-- Idempotent: safe to re-run on every startup.

CREATE TABLE IF NOT EXISTS symbol_bars (
  symbol      TEXT          NOT NULL,
  trade_date  DATE          NOT NULL,
  open        NUMERIC(18,4) NOT NULL,
  high        NUMERIC(18,4) NOT NULL,
  low         NUMERIC(18,4) NOT NULL,
  close       NUMERIC(18,4) NOT NULL,
  volume      BIGINT        NOT NULL DEFAULT 0,
  source      TEXT          NOT NULL DEFAULT 'yahoo',
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  PRIMARY KEY (symbol, trade_date)
);

CREATE INDEX IF NOT EXISTS idx_symbol_bars_trade_date
  ON symbol_bars (trade_date DESC);
