// ── Transaction Service — Phase 3 / Phase 4 ──────────────────────────────────
// Handles BUY and SELL operations using the Average Cost Method.
// All writes (position update + trade_history insert) run inside a single
// PostgreSQL transaction — no partial writes possible.
//
// Average Cost Method:
//   BUY into existing position:
//     new_avg = ((old_qty × old_avg) + (new_qty × new_price)) / (old_qty + new_qty)
//
//   SELL (partial or full):
//     realized_pnl = (sell_price − avg_buy_price) × qty_sold
//     avg_buy_price does NOT change for remaining shares
//
// Phase 4: cap_category stored at buy time from UNIVERSE_MAP
// Phase 2 (plan): when CHARGE_MODEL_ENABLED=true, India charges are computed
// per trade (charges.js), buy-side charges accumulate in
// positions.charges_buy_total and are allocated proportionally on partial
// sells. realized_pnl stays gross; realized_pnl_net = gross − buy-charge
// allocation − sell charges. With the flag off all new columns stay NULL.

const { UNIVERSE_MAP } = require('./universe');
const charges = require('./charges');

function resolveCap(symbol, exchange) {
  const suffix = (exchange || 'NSE').toUpperCase() === 'BSE' ? '.BO' : '.NS';
  return UNIVERSE_MAP[`${symbol.toUpperCase()}${suffix}`]?.cap || null;
}

class TransactionService {
  constructor(db) {
    this.db = db;
  }

  // ── BUY ───────────────────────────────────────────────────────────────────
  // Creates a new position OR averages into an existing open/partial position.
  // Returns the updated/created position row + the trade_history row.
  async buy(userId, data) {
    const {
      symbol,
      exchange      = 'NSE',
      company_name  = null,
      sector        = null,
      industry      = null,
      quantity,
      price,
      buy_date      = new Date().toISOString().slice(0, 10),
      stop_loss     = null,
      target        = null,
      notes         = null,
      product       = 'delivery',
    } = data;

    if (!symbol || !quantity || !price) {
      throw new Error('symbol, quantity, and price are required');
    }
    if (Number(quantity) <= 0) throw new Error('quantity must be greater than 0');
    if (Number(price) <= 0)    throw new Error('price must be greater than 0');

    const sym  = symbol.toUpperCase();
    const exch = (exchange || 'NSE').toUpperCase();
    const qty  = Number(quantity);
    const px   = Number(price);

    const buyCharges = charges.chargesEnabled()
      ? charges.computeCharges({ side: 'buy', product, exchange: exch, quantity: qty, price: px })
      : null;
    const buyChargeTotal = buyCharges ? buyCharges.total : null;

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      // Check for existing open/partial position on this symbol
      const existing = await client.query(
        `SELECT id, quantity, average_buy_price, status, charges_buy_total
           FROM positions
          WHERE user_id = $1
            AND symbol  = $2
            AND exchange = $3
            AND status IN ('open','partial')
          LIMIT 1`,
        [userId, sym, exch]
      );

      let position;
      let transactionType = 'BUY';

      if (existing.rows.length > 0) {
        // ── Average into existing position ──────────────────────────────────
        const pos     = existing.rows[0];
        const oldQty  = Number(pos.quantity);
        const oldAvg  = Number(pos.average_buy_price);
        const newQty  = oldQty + qty;
        const newAvg  = ((oldQty * oldAvg) + (qty * px)) / newQty;

        const updated = await client.query(
          `UPDATE positions
              SET quantity          = $1,
                  average_buy_price = $2,
                  status            = 'open',
                  stop_loss         = COALESCE($3, stop_loss),
                  target            = COALESCE($4, target),
                  charges_buy_total = COALESCE(charges_buy_total, 0) + COALESCE($5, 0)
            WHERE id = $6
            RETURNING *`,
          [newQty, newAvg, stop_loss, target, buyChargeTotal, pos.id]
        );
        position = updated.rows[0];
      } else {
        // ── Create new position ─────────────────────────────────────────────
        const cap_category = data.cap_category || resolveCap(sym, exch);
        const inserted = await client.query(
          `INSERT INTO positions
             (user_id, symbol, exchange, company_name, sector, industry,
              cap_category, quantity, average_buy_price, buy_date, stop_loss, target, notes, status,
              charges_buy_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'open',$14)
           RETURNING *`,
          [userId, sym, exch, company_name, sector, industry,
           cap_category, qty, px, buy_date, stop_loss, target, notes,
           buyChargeTotal]
        );
        position = inserted.rows[0];
      }

      // ── Record trade history ────────────────────────────────────────────
      const tradeRow = await client.query(
        `INSERT INTO trade_history
           (user_id, position_id, symbol, exchange, company_name,
            action, transaction_type, quantity, price, total_value,
            notes, charges_total, charges_breakdown, net_value, product, executed_at)
         VALUES ($1,$2,$3,$4,$5,'BUY',$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
         RETURNING *`,
        [userId, position.id, sym, exch, company_name,
         transactionType, qty, px, qty * px, notes,
         buyChargeTotal,
         buyCharges || null,
         buyCharges ? charges.round2(qty * px + buyCharges.total) : null,
         buyCharges ? buyCharges.product : null]
      );

      await client.query('COMMIT');
      return { position, trade: tradeRow.rows[0] };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  // ── SELL ──────────────────────────────────────────────────────────────────
  // Partial or full exit using Average Cost Method.
  // realized_pnl = (sell_price − avg_buy_price) × qty_sold
  // avg_buy_price does NOT change for remaining shares.
  async sell(userId, data) {
    const {
      position_id,
      quantity,
      price,
      notes   = null,
      product = 'delivery',
    } = data;

    if (!position_id || !quantity || !price) {
      throw new Error('position_id, quantity, and price are required');
    }
    if (Number(quantity) <= 0) throw new Error('quantity must be greater than 0');
    if (Number(price) <= 0)    throw new Error('price must be greater than 0');

    const qty = Number(quantity);
    const px  = Number(price);

    const client = await this.db.connect();
    try {
      await client.query('BEGIN');

      // Lock the position row for update
      const posResult = await client.query(
        `SELECT * FROM positions
          WHERE id = $1 AND user_id = $2
            AND status IN ('open','partial')
          FOR UPDATE`,
        [position_id, userId]
      );

      if (posResult.rows.length === 0) {
        throw new Error('Position not found, already closed, or not owned by user');
      }

      const pos        = posResult.rows[0];
      const currentQty = Number(pos.quantity);
      const avgCost    = Number(pos.average_buy_price);

      if (qty > currentQty) {
        throw new Error(
          `Cannot sell ${qty} — only ${currentQty} shares held`
        );
      }

      // ── Average Cost Method: realized P&L (gross) ──────────────────────
      const realizedPnl    = (px - avgCost) * qty;
      const holdingDays    = Math.floor(
        (Date.now() - new Date(pos.buy_date).getTime()) / 86400000
      );
      const remainingQty   = currentQty - qty;
      const isFull         = remainingQty === 0;
      const transactionType = isFull ? 'SELL' : 'PARTIAL_SELL';

      // ── Charge model (only when enabled) ──────────────────────────────
      // Buy-side charges accumulated on the position are allocated in
      // proportion to the shares sold; remaining charges stay with the
      // remaining shares. Allocation is maintained even when the flag is
      // off so toggling it never double-counts past buys.
      const prevBuyCharges = pos.charges_buy_total != null
        ? Number(pos.charges_buy_total)
        : null;
      const buyChargeAlloc = prevBuyCharges != null
        ? charges.allocateBuyCharges(prevBuyCharges, qty, currentQty)
        : 0;
      const newBuyCharges = prevBuyCharges != null
        ? (isFull ? 0 : charges.round2(Math.max(0, prevBuyCharges - buyChargeAlloc)))
        : null;

      const sellCalc = charges.chargesEnabled()
        ? charges.computeCharges({ side: 'sell', product, exchange: pos.exchange, quantity: qty, price: px })
        : null;
      const netRealizedPnl = sellCalc
        ? charges.netSellPnl({
            grossPnl: realizedPnl,
            sellCharges: sellCalc.total,
            buyChargeAllocation: buyChargeAlloc,
          })
        : null;
      const newRealizedNet = netRealizedPnl != null
        ? charges.round2((Number(pos.realized_pnl_net) || 0) + netRealizedPnl)
        : (pos.realized_pnl_net != null ? Number(pos.realized_pnl_net) : null);

      // ── Update position ────────────────────────────────────────────────
      let updatedPos;
      if (isFull) {
        // Full exit — calculate weighted average exit price
        // Fetch previous sell trades to compute weighted avg exit
        const prevSells = await client.query(
          `SELECT quantity, price FROM trade_history
            WHERE position_id = $1
              AND transaction_type IN ('SELL','PARTIAL_SELL')`,
          [position_id]
        );
        let totalSoldQty   = qty;
        let totalSoldValue = qty * px;
        for (const row of prevSells.rows) {
          totalSoldQty   += Number(row.quantity);
          totalSoldValue += Number(row.quantity) * Number(row.price);
        }
        const weightedExitPrice = totalSoldValue / totalSoldQty;

        const res = await client.query(
          `UPDATE positions
              SET quantity          = 0,
                  status            = 'closed',
                  realized_pnl      = realized_pnl + $1,
                  realized_pnl_net  = $3,
                  charges_buy_total = $4,
                  closed_at         = NOW(),
                  exit_price        = $2
            WHERE id = $5
            RETURNING *`,
          [realizedPnl, weightedExitPrice, newRealizedNet, newBuyCharges, position_id]
        );
        updatedPos = res.rows[0];
      } else {
        // Partial exit — avg_buy_price unchanged
        const res = await client.query(
          `UPDATE positions
              SET quantity          = $1,
                  status            = 'partial',
                  realized_pnl      = realized_pnl + $2,
                  realized_pnl_net  = $3,
                  charges_buy_total = $4
            WHERE id = $5
            RETURNING *`,
          [remainingQty, realizedPnl, newRealizedNet, newBuyCharges, position_id]
        );
        updatedPos = res.rows[0];
      }

      // ── Record trade history ────────────────────────────────────────────
      const pnlPct = (realizedPnl / (avgCost * qty)) * 100;

      const tradeRow = await client.query(
        `INSERT INTO trade_history
           (user_id, position_id, symbol, exchange, company_name,
            action, transaction_type, quantity, price, total_value,
            pnl, pnl_pct, holding_days, notes,
            charges_total, charges_breakdown, net_pnl, net_value, product, executed_at)
         VALUES ($1,$2,$3,$4,$5,
                 $6,$7,$8,$9,$10,
                 $11,$12,$13,$14,
                 $15,$16,$17,$18,$19,NOW())
         RETURNING *`,
        [
          userId, position_id,
          pos.symbol, pos.exchange, pos.company_name,
          transactionType === 'SELL' ? 'SELL' : 'PARTIAL',
          transactionType,
          qty, px, qty * px,
          realizedPnl, pnlPct, holdingDays,
          notes,
          sellCalc ? sellCalc.total : null,
          sellCalc || null,
          netRealizedPnl,
          sellCalc ? charges.round2(qty * px - sellCalc.total) : null,
          sellCalc ? sellCalc.product : null,
        ]
      );

      await client.query('COMMIT');
      return { position: updatedPos, trade: tradeRow.rows[0] };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
}

module.exports = TransactionService;
