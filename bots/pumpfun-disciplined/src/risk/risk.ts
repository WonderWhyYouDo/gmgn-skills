import type { BotConfig } from "../config.js";
import type { DayLedger } from "../state/types.js";
import { dayKey, localMinutes } from "../util/num.js";

export interface EntryContext {
  nowMs: number;
  balanceSol: number;
  hasOpenPosition: boolean;
  nonBotHoldings: string[];
  killSwitchExternal: boolean; // env flag or kill file
}

export function freshLedger(day: string): DayLedger {
  return { day, realizedPnlSol: 0, entries: 0, killTripped: false };
}

/** Roll the ledger over at the configured day boundary (America/Chicago by default). */
export function rollLedger(ledger: DayLedger, nowMs: number, cfg: BotConfig): DayLedger {
  const day = dayKey(nowMs, cfg.risk.day_boundary_timezone);
  return ledger.day === day ? ledger : freshLedger(day);
}

export function recordClose(ledger: DayLedger, pnlSol: number, cfg: BotConfig): DayLedger {
  const next = { ...ledger, realizedPnlSol: ledger.realizedPnlSol + pnlSol };
  if (cfg.risk.kill_switch_enabled && -next.realizedPnlSol >= cfg.risk.kill_switch_daily_loss_sol && !next.killTripped) {
    next.killTripped = true;
    next.killReason = `daily loss ${(-next.realizedPnlSol).toFixed(4)} SOL >= kill_switch_daily_loss_sol ${cfg.risk.kill_switch_daily_loss_sol}`;
  }
  return next;
}

export function withinTradingHours(nowMs: number, cfg: BotConfig): boolean {
  const th = cfg.risk.trading_hours;
  if (!th.enabled) return true;
  const toMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
  const m = localMinutes(nowMs, cfg.risk.day_boundary_timezone);
  const a = toMin(th.start);
  const b = toMin(th.end);
  return a <= b ? m >= a && m < b : m >= a || m < b;
}

/** Every reason a new entry is not allowed right now. Empty list = allowed. */
export function entryBlockers(ledger: DayLedger, ctx: EntryContext, cfg: BotConfig): string[] {
  const r = cfg.risk;
  const p = cfg.position;
  const out: string[] = [];
  if (ctx.hasOpenPosition && p.one_position_at_a_time) out.push("position_open");
  if (r.kill_switch_enabled && ctx.killSwitchExternal) out.push("kill_switch_flag");
  if (ledger.killTripped) out.push(`kill_switch_tripped(${ledger.killReason ?? ""})`);
  const loss = -ledger.realizedPnlSol;
  if (loss >= r.daily_loss_cap_sol) out.push(`daily_loss_cap(${loss.toFixed(4)})`);
  else if (r.count_open_position_as_full_loss && loss + p.buy_size_sol > r.daily_loss_cap_sol) out.push(`daily_loss_cap_with_open_risk(${(loss + p.buy_size_sol).toFixed(4)})`);
  if (ledger.entries >= r.max_trades_per_day) out.push(`max_trades_per_day(${ledger.entries})`);
  const fees = cfg.gmgn.priority_fee_sol + cfg.gmgn.tip_fee_sol;
  if (ctx.balanceSol - p.buy_size_sol - fees < p.fee_reserve_sol) out.push(`fee_reserve(balance=${ctx.balanceSol.toFixed(4)})`);
  if (p.block_if_non_bot_holdings && ctx.nonBotHoldings.length > 0) out.push(`non_bot_holdings(${ctx.nonBotHoldings.join(",")})`);
  if (!withinTradingHours(ctx.nowMs, cfg)) out.push("outside_trading_hours");
  return out;
}
