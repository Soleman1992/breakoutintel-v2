CREATE TABLE IF NOT EXISTS nse_universe (
  symbol            TEXT PRIMARY KEY,
  name              TEXT,
  series            TEXT,
  isin              TEXT,
  listing_date      TEXT,
  paid_up_value     NUMERIC,
  market_lot        INTEGER,
  face_value        NUMERIC,
  sector            TEXT,
  industry          TEXT,
  cap               TEXT,
  source            TEXT NOT NULL DEFAULT 'nse-equity-list',
  active            BOOLEAN NOT NULL DEFAULT TRUE,
  fetched_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nse_universe_active ON nse_universe (active);
