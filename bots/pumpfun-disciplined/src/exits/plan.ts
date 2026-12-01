import type { StrategyConditionOrder } from "gmgn-cli/dist/client/OpenApiClient.js";
import type { BotConfig } from "../config.js";

/**
 * The server-side exit ladder attached to every live buy (GMGN `--condition-orders`,
 * sell_ratio_type = hold_amount so each sell is a share of what is held at trigger time).
 *
 *   TP1      profit_stop        +tp1_pct           sell tp1_sell_fraction
 *   TP2      profit_stop        +(tp2_multiple-1)  sell tp2_sell_fraction of the remainder   (optional)
 *   Hard     loss_stop          hard_stop_pct      sell 100%
 *   Trail    profit_stop_trace  activates at +trail_activation_pct, sells 100% after a
 *                               trail_drop_from_peak_pct fall from the peak
 *
 * With the defaults (+50% activation, 30% trail) the trailing exit can never fire below
 * 1.5 x 0.7 = 1.05 x entry, so after TP1 GMGN itself keeps the remainder above breakeven.
 * The local engine still enforces breakeven, the time stop and red flags.
 */
export function buildConditionOrders(cfg: BotConfig): StrategyConditionOrder[] {
  const x = cfg.exits;
  const pct = (v: number) => String(Math.round(v * 100) / 100);
  const orders: StrategyConditionOrder[] = [
    { order_type: "profit_stop", side: "sell", price_scale: pct(x.tp1_pct), sell_ratio: pct(x.tp1_sell_fraction * 100) },
  ];
  if (x.tp2_enabled) {
    orders.push({ order_type: "profit_stop", side: "sell", price_scale: pct((x.tp2_multiple - 1) * 100), sell_ratio: pct(x.tp2_sell_fraction * 100) });
  }
  orders.push({ order_type: "loss_stop", side: "sell", price_scale: pct(Math.abs(x.hard_stop_pct)), sell_ratio: "100" });
  orders.push({
    order_type: "profit_stop_trace",
    side: "sell",
    price_scale: pct(x.trail_activation_pct),
    sell_ratio: "100",
    drawdown_rate: pct(x.trail_drop_from_peak_pct),
  });
  return orders;
}

/** Lowest multiple of entry at which the server-side trailing exit can fire. */
export function worstTrailExitMultiple(cfg: BotConfig): number {
  return (1 + cfg.exits.trail_activation_pct / 100) * (1 - cfg.exits.trail_drop_from_peak_pct / 100);
}
