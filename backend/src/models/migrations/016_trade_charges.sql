-- 016_trade_charges.sql — India charge model + net P&L
--
-- All columns are nullable on purpose: NULL means "not computed" (charge model
-- disabled or trade predates the flag). A zero would falsely claim "free".
-- Idempotent: safe to re-run on every startup.

ALTER TABLE positions
  ADD COLUMN IF NOT EXISTS charges_buy_total NUMERIC(14, 2),
  ADD COLUMN IF NOT EXISTS realized_pnl_net  NUMERIC(14, 2);

ALTER TABLE trade_history
  ADD COLUMN IF NOT EXISTS charges_total     NUMERIC(14, 2),
  ADD COLUMN IF NOT EXISTS charges_breakdown JSONB,
  ADD COLUMN IF NOT EXISTS net_pnl           NUMERIC(14, 2),
  ADD COLUMN IF NOT EXISTS net_value         NUMERIC(14, 2),
  ADD COLUMN IF NOT EXISTS product           VARCHAR(10);
