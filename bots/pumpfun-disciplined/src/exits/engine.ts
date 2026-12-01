import type { BotConfig } from "../config.js";
import type { Position } from "../state/types.js";

/**
 * Exit engine (Section 4.1). Pure function: position + one price tick -> actions.
 *
 * Price basis: GMGN mark price in USD (token info `price.price`). That is the same basis GMGN's
 * server-side TP/SL orders use (a percentage of the open price), so the paper simulation and the
 * live server orders trigger on the same number. Fill prices are a separate question: paper mode
 * applies a fee + slippage model, live mode records what GMGN reports.
 *
 * Paper mode (serverManaged = false): this engine is the only enforcer of every exit.
 * Live mode  (serverManaged = true):  GMGN enforces TP1 / TP2 / hard stop / trailing on its servers.
 *   This engine enforces the rules GMGN cannot express (time stop, breakeven after TP1, red flags)
 *   and acts as a watchdog: if a server-side trigger has clearly been passed for longer than the
 *   grace period without GMGN acting, it sells locally.
 */

export interface ExitTick {
  nowMs: number;
  priceUsd: number;
  /** red-flag codes detected this tick (dev sold, smart money dumping, liquidity pulled) */
  redFlags: string[];
}

export type StopSource = "hard_stop" | "breakeven_stop" | "trail_stop";

export interface StopInfo {
  priceUsd: number;
  source: StopSource;
}

export interface ExitAction {
  kind: "sell";
  /** fraction of the CURRENTLY HELD tokens to sell */
  fraction: number;
  reason: string;
  /** the trigger level that fired (for slippage-gap measurement and logging) */
  triggerPriceUsd: number;
  /** when true the action closes the position and must not be skipped for slippage reasons except per stop_breach_policy */
  protective: boolean;
}

export interface ExitDecision {
  actions: ExitAction[];
  peakPriceUsd: number;
  stop: StopInfo;
  watch: Record<string, number>;
}

export function levels(pos: Pick<Position, "entryPriceUsd">, cfg: BotConfig) {
  const e = pos.entryPriceUsd;
  const x = cfg.exits;
  return {
    tp1: e * (1 + x.tp1_pct / 100),
    tp2: e * x.tp2_multiple,
    hard: e * (1 + x.hard_stop_pct / 100),
    breakeven: e * (1 + x.breakeven_buffer_pct / 100),
    trailActivation: e * (1 + x.trail_activation_pct / 100),
  };
}

/** The stop that protects the bag right now: max(hard stop, breakeven after TP1, trail once active). */
export function currentStop(pos: Pick<Position, "entryPriceUsd" | "tp1Done">, peakPriceUsd: number, cfg: BotConfig): StopInfo {
  const L = levels(pos, cfg);
  let stop: StopInfo = { priceUsd: L.hard, source: "hard_stop" };
  if (pos.tp1Done && cfg.exits.move_stop_to_breakeven_after_tp1 && L.breakeven > stop.priceUsd) {
    stop = { priceUsd: L.breakeven, source: "breakeven_stop" };
  }
  if (peakPriceUsd >= L.trailActivation) {
    // Trail floor is entry: never trail below where we bought.
    const trail = Math.max(peakPriceUsd * (1 - cfg.exits.trail_drop_from_peak_pct / 100), pos.entryPriceUsd);
    if (trail > stop.priceUsd) stop = { priceUsd: trail, source: "trail_stop" };
  }
  return stop;
}

export function decideExits(pos: Position, tick: ExitTick, cfg: BotConfig, serverManaged: boolean): ExitDecision {
  const x = cfg.exits;
  const price = tick.priceUsd;
  const peak = Math.max(pos.peakPriceUsd, price);
  const stop = currentStop(pos, peak, cfg);
  const L = levels(pos, cfg);
  const watch = { ...pos.watch };
  const actions: ExitAction[] = [];
  const sellAll = (reason: string, trigger: number) => actions.push({ kind: "sell", fraction: 1, reason, triggerPriceUsd: trigger, protective: true });
  const done = (): ExitDecision => ({ actions, peakPriceUsd: peak, stop, watch });

  if (!(price > 0) || pos.tokens <= 0) return done();

  // 1. Red flags: sell 100% immediately (always local; GMGN has no rule for these).
  if (x.red_flag_exit_100pct && tick.redFlags.length > 0) {
    sellAll(`red_flag:${tick.redFlags.join("+")}`, price);
    return done();
  }

  // 2. Time stop: TP1 not reached within N minutes -> exit everything (always local).
  if (x.time_stop_enabled && !pos.tp1Done && tick.nowMs - pos.openedAtMs >= x.time_stop_minutes * 60_000) {
    sellAll("time_stop", price);
    return done();
  }

  if (!serverManaged) {
    // 3. Stops (hard / breakeven / trail), enforced locally.
    if (price <= stop.priceUsd) {
      sellAll(stop.source, stop.priceUsd);
      return done();
    }
    // 4. Take-profits. TP1 first; TP2 may fire on the same tick after TP1 (sequential, on the remainder).
    let tp1Now = false;
    if (!pos.tp1Done && price >= L.tp1) {
      actions.push({ kind: "sell", fraction: x.tp1_sell_fraction, reason: "tp1", triggerPriceUsd: L.tp1, protective: false });
      tp1Now = true;
    }
    if (x.tp2_enabled && !pos.tp2Done && (pos.tp1Done || tp1Now) && price >= L.tp2) {
      actions.push({ kind: "sell", fraction: x.tp2_sell_fraction, reason: "tp2", triggerPriceUsd: L.tp2, protective: false });
    }
    return done();
  }

  // ---- Server-managed (live) ----
  // 3. Breakeven after TP1: GMGN's ladder has no "move stop" primitive, so this is ours.
  if (pos.tp1Done && x.move_stop_to_breakeven_after_tp1 && price <= L.breakeven) {
    sellAll("breakeven_stop", L.breakeven);
    return done();
  }

  // 4. Watchdogs over the server-side orders.
  const graceMs = x.watchdog_grace_seconds * 1000;
  const margin = x.watchdog_margin_pct / 100;
  const overdue = (key: string, condition: boolean): boolean => {
    if (!condition) {
      delete watch[key];
      return false;
    }
    watch[key] ??= tick.nowMs;
    return tick.nowMs - watch[key]! >= graceMs;
  };
  if (overdue("stop", price <= stop.priceUsd * (1 - margin))) {
    sellAll(`watchdog:${stop.source}`, stop.priceUsd);
    return done();
  }
  if (overdue("tp1", !pos.tp1Done && price >= L.tp1 * (1 + margin))) {
    actions.push({ kind: "sell", fraction: x.tp1_sell_fraction, reason: "watchdog:tp1", triggerPriceUsd: L.tp1, protective: false });
  }
  if (x.tp2_enabled && overdue("tp2", pos.tp1Done && !pos.tp2Done && price >= L.tp2 * (1 + margin))) {
    actions.push({ kind: "sell", fraction: x.tp2_sell_fraction, reason: "watchdog:tp2", triggerPriceUsd: L.tp2, protective: false });
  }
  return done();
}

/** How far below the trigger the actual price is, in percent (0 when at or above). */
export function gapBelowPct(priceUsd: number, triggerUsd: number): number {
  return triggerUsd > 0 && priceUsd < triggerUsd ? (1 - priceUsd / triggerUsd) * 100 : 0;
}

/** Red flags from comparing a fresh snapshot with the context recorded at entry. */
export function detectRedFlags(
  entry: Position["entry"],
  now: { creatorStatus: string; smartWallets: number; kolWallets: number; bundlerWallets: number; liquidityUsd: number; launchpadStatus?: number },
  cfg: BotConfig,
): string[] {
  const rf = cfg.exits.red_flags;
  const flags: string[] = [];
  if (rf.dev_sold && entry.creatorStatus !== "sell" && now.creatorStatus === "sell") flags.push("dev_sold");
  const smartBefore = entry.smartWallets + entry.kolWallets;
  const smartNow = now.smartWallets + now.kolWallets;
  if (rf.smart_wallets_drop > 0 && smartBefore - smartNow >= rf.smart_wallets_drop) flags.push(`smart_money_exit(${smartBefore}->${smartNow})`);
  if (rf.bundler_wallets_drop_pct > 0 && entry.bundlerWallets >= 3) {
    const drop = (1 - now.bundlerWallets / entry.bundlerWallets) * 100;
    if (drop >= rf.bundler_wallets_drop_pct) flags.push(`bundlers_selling(${entry.bundlerWallets}->${now.bundlerWallets})`);
  }
  // Liquidity can only be pulled after migration; on the bonding curve a drop is just price.
  if (rf.liquidity_drop_pct > 0 && now.launchpadStatus === 2 && entry.launchpadStatus === 2 && entry.liquidityUsd > 0) {
    const drop = (1 - now.liquidityUsd / entry.liquidityUsd) * 100;
    if (drop >= rf.liquidity_drop_pct) flags.push(`liquidity_pulled(${drop.toFixed(0)}%)`);
  }
  return flags;
}
