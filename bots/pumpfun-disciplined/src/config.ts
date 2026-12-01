import { readFileSync } from "node:fs";
import { parse } from "yaml";

export type Mode = "paper" | "live";
export type Plan = "free" | "plus" | "pro";

export interface BotConfig {
  mode: Mode;
  gmgn: {
    api_key_env: string;
    signing_key_env: string;
    wallet_address_env: string;
    plan: Plan;
    anti_mev: boolean;
    priority_fee_sol: number;
    tip_fee_sol: number;
    buy_slippage_pct: number;
  };
  position: {
    one_position_at_a_time: boolean;
    buy_size_sol: number;
    fee_reserve_sol: number;
    leave_non_bot_holdings_alone: boolean;
    block_if_non_bot_holdings: boolean;
    non_bot_holding_dust_usd: number;
  };
  universe: {
    only_pumpfun: boolean;
    entry_mc_min_usd: number;
    entry_mc_max_usd: number;
    entry_mc_ideal_min_usd: number;
    entry_mc_ideal_max_usd: number;
    token_age_min_seconds: number;
    token_age_max_seconds: number;
    min_5m_volume_usd: number;
    min_holders: number;
    min_liquidity_usd: number;
    top10_holder_pct_max: number;
    sniper_pct_max: number;
    phishing_pct_max: number;
    insider_pct_max: number | null;
    max_tax_pct: number;
    mint_renounced: boolean;
    freeze_renounced: boolean;
    dev_hold_pct_max: number;
    skip_if_dev_sold: boolean;
    bot_degen_pct_max: number;
    skip_wash_trading: boolean;
    skip_brand_clones: boolean;
    skip_stablecoin_lookalikes: boolean;
    skip_copycats_of_runners: boolean;
    runner_mc_usd: number;
    brand_blocklist: string[];
    skip_serial_bundled_deployers: boolean;
    serial_deployer_min_launches: number;
    serial_deployer_bundler_pct: number;
    skip_spike_and_dump: boolean;
    spike_multiple: number;
    spike_dump_pct: number;
    skip_parabolic_top: boolean;
    parabolic_last_minute_pct: number;
    skip_down_50pct_from_high: boolean;
    skip_near_full_curve_no_pullback: boolean;
    near_full_curve_pct: number;
    extra_strict_under_age_seconds: number;
    require_higher_lows: boolean;
    min_buy_sell_ratio_5m: number;
    max_volume_per_holder_usd: number;
    min_avg_trade_usd: number;
  };
  bundler: {
    max_ok: number;
    max_with_momentum: number;
    max_with_smart_money: number;
    hard_cap: number;
    momentum_min_buy_sell_volume_ratio: number;
    smart_money_min_wallets: number;
    recheck_immediately_before_buy: boolean;
  };
  entry: {
    style: "pullback";
    watch_seconds: number;
    tick_seconds: number;
    pullback_lookback_seconds: number;
    pullback_min_pct: number;
    pullback_max_pct: number;
    support_hold_seconds: number;
    max_green_ticks_in_row: number;
  };
  exits: {
    tp1_pct: number;
    tp1_sell_fraction: number;
    move_stop_to_breakeven_after_tp1: boolean;
    breakeven_buffer_pct: number;
    tp2_enabled: boolean;
    tp2_multiple: number;
    tp2_sell_fraction: number;
    trail_activation_pct: number;
    trail_drop_from_peak_pct: number;
    hard_stop_pct: number;
    exit_slippage_ladder_pct: number[];
    stop_breach_policy: "exit_anyway" | "hold_and_alert";
    time_stop_enabled: boolean;
    time_stop_minutes: number;
    red_flag_exit_100pct: boolean;
    red_flags: {
      dev_sold: boolean;
      smart_wallets_drop: number;
      bundler_wallets_drop_pct: number;
      liquidity_drop_pct: number;
    };
    server_side_orders: boolean;
    watchdog_grace_seconds: number;
    watchdog_margin_pct: number;
  };
  risk: {
    daily_loss_cap_sol: number;
    max_trades_per_day: number;
    count_open_position_as_full_loss: boolean;
    day_boundary_timezone: string;
    kill_switch_enabled: boolean;
    kill_switch_daily_loss_sol: number;
    kill_switch_flag_env: string;
    kill_switch_file: string;
    kill_switch_on_trip: "halt_new_entries" | "flatten_all";
    unexplained_balance_tolerance_sol: number;
    trading_hours: { enabled: boolean; start: string; end: string };
  };
  paper: {
    starting_balance_sol: number;
    fee_pct_per_side: number;
    slippage_pct_per_side: number;
  };
  data: {
    scan_interval_seconds: number;
    position_loop_seconds: number;
    max_candidates_to_analyst: number;
    trenches_limit: number;
  };
  logging: {
    dir: string;
    decisions_csv: string;
    trades_csv: string;
    state_file: string;
    alerts_log: string;
  };
}

export class ConfigError extends Error {}

export function loadConfig(path: string): BotConfig {
  const raw = parse(readFileSync(path, "utf-8")) as unknown;
  return validateConfig(raw);
}

/** Validates shape and the safety-relevant ranges. Throws ConfigError listing every problem. */
export function validateConfig(raw: unknown): BotConfig {
  const problems: string[] = [];
  const c = raw as BotConfig;
  const req = (path: string, ok: boolean, msg: string) => {
    if (!ok) problems.push(`${path}: ${msg}`);
  };
  const isNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);

  req("config", typeof raw === "object" && raw !== null, "must be a YAML mapping");
  if (problems.length) throw new ConfigError(problems.join("\n"));

  const sections = ["gmgn", "position", "universe", "bundler", "entry", "exits", "risk", "paper", "data", "logging"] as const;
  for (const s of sections) req(s, typeof c[s] === "object" && c[s] !== null, "section missing");
  if (problems.length) throw new ConfigError(problems.join("\n"));

  req("mode", c.mode === "paper" || c.mode === "live", "must be paper or live");
  req("gmgn.plan", ["free", "plus", "pro"].includes(c.gmgn.plan), "must be free, plus or pro");
  req("position.buy_size_sol", isNum(c.position.buy_size_sol) && c.position.buy_size_sol > 0 && c.position.buy_size_sol <= 0.05,
    "must be > 0 and <= 0.05 (raising size is the operator's decision, not the bot's)");
  req("position.fee_reserve_sol", isNum(c.position.fee_reserve_sol) && c.position.fee_reserve_sol >= 0.01, "must be >= 0.01");
  req("position.one_position_at_a_time", c.position.one_position_at_a_time === true, "must stay true");
  req("universe.entry_mc_max_usd", isNum(c.universe.entry_mc_max_usd) && c.universe.entry_mc_max_usd <= 25000, "must be <= 25000");
  req("universe.entry_mc_min_usd", isNum(c.universe.entry_mc_min_usd) && c.universe.entry_mc_min_usd < c.universe.entry_mc_max_usd, "must be below entry_mc_max_usd");
  req("universe.only_pumpfun", c.universe.only_pumpfun === true, "must stay true");
  req("bundler.hard_cap", isNum(c.bundler.hard_cap) && c.bundler.hard_cap <= 35, "must be <= 35");
  req("bundler tiers", c.bundler.max_ok <= c.bundler.max_with_momentum && c.bundler.max_with_momentum <= c.bundler.max_with_smart_money && c.bundler.max_with_smart_money <= c.bundler.hard_cap,
    "must satisfy max_ok <= max_with_momentum <= max_with_smart_money <= hard_cap");
  req("exits.tp1_pct", isNum(c.exits.tp1_pct) && c.exits.tp1_pct > 0, "must be > 0 (the +50% take-profit may not be dropped)");
  req("exits.tp1_sell_fraction", isNum(c.exits.tp1_sell_fraction) && c.exits.tp1_sell_fraction > 0 && c.exits.tp1_sell_fraction <= 1, "must be in (0, 1]");
  req("exits.tp2_sell_fraction", isNum(c.exits.tp2_sell_fraction) && c.exits.tp2_sell_fraction > 0 && c.exits.tp2_sell_fraction <= 1, "must be in (0, 1]");
  req("exits.hard_stop_pct", isNum(c.exits.hard_stop_pct) && c.exits.hard_stop_pct < 0 && c.exits.hard_stop_pct > -100, "must be negative, e.g. -30");
  req("exits.trail_drop_from_peak_pct", isNum(c.exits.trail_drop_from_peak_pct) && c.exits.trail_drop_from_peak_pct > 0 && c.exits.trail_drop_from_peak_pct < 100, "must be in (0, 100)");
  req("exits.exit_slippage_ladder_pct", Array.isArray(c.exits.exit_slippage_ladder_pct) && c.exits.exit_slippage_ladder_pct.length > 0 && c.exits.exit_slippage_ladder_pct.every((x) => isNum(x) && x > 0 && x <= 50),
    "must be a non-empty list of percentages in (0, 50]");
  req("exits.stop_breach_policy", ["exit_anyway", "hold_and_alert"].includes(c.exits.stop_breach_policy), "must be exit_anyway or hold_and_alert");
  req("exits.time_stop_minutes", isNum(c.exits.time_stop_minutes) && c.exits.time_stop_minutes > 0, "must be > 0");
  req("risk.daily_loss_cap_sol", isNum(c.risk.daily_loss_cap_sol) && c.risk.daily_loss_cap_sol > 0, "must be > 0");
  req("risk.max_trades_per_day", Number.isInteger(c.risk.max_trades_per_day) && c.risk.max_trades_per_day > 0, "must be a positive integer");
  req("risk.kill_switch_on_trip", ["halt_new_entries", "flatten_all"].includes(c.risk.kill_switch_on_trip), "must be halt_new_entries or flatten_all");
  req("risk.day_boundary_timezone", isValidTimeZone(c.risk.day_boundary_timezone), "must be an IANA time zone");
  req("risk.trading_hours", /^\d\d:\d\d$/.test(c.risk.trading_hours?.start ?? "") && /^\d\d:\d\d$/.test(c.risk.trading_hours?.end ?? ""), "start/end must be HH:MM");
  req("data.position_loop_seconds", isNum(c.data.position_loop_seconds) && c.data.position_loop_seconds >= 1 && c.data.position_loop_seconds <= 10, "must be 1-10 seconds");
  req("data.scan_interval_seconds", isNum(c.data.scan_interval_seconds) && c.data.scan_interval_seconds >= 5, "must be >= 5 seconds");

  if (problems.length) throw new ConfigError(problems.join("\n"));
  return c;
}

function isValidTimeZone(tz: unknown): boolean {
  if (typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface Secrets {
  apiKey?: string;
  signingKeyPem?: string;
  walletAddress?: string;
}

/** Reads secrets from the environment only. Values are never logged. */
export function readSecrets(cfg: BotConfig, env: NodeJS.ProcessEnv = process.env): Secrets {
  const pem = env[cfg.gmgn.signing_key_env];
  return {
    apiKey: env[cfg.gmgn.api_key_env] || undefined,
    signingKeyPem: pem ? pem.replace(/\\n/g, "\n") : undefined,
    walletAddress: env[cfg.gmgn.wallet_address_env] || undefined,
  };
}

/** Live trading needs three locks: mode: live, the confirmation env var, and a plan that can afford swap weight. */
export function liveLocks(cfg: BotConfig, secrets: Secrets, env: NodeJS.ProcessEnv = process.env): string[] {
  const missing: string[] = [];
  if (cfg.mode !== "live") missing.push("config mode is not live");
  if (env.BOT_LIVE_CONFIRM !== "I_UNDERSTAND") missing.push("BOT_LIVE_CONFIRM is not set to I_UNDERSTAND");
  if (cfg.gmgn.plan === "free") missing.push("GMGN free plan cannot send swaps (swap weight 10 > bucket capacity 5); use plus or pro");
  if (!secrets.apiKey) missing.push(`${cfg.gmgn.api_key_env} not set`);
  if (!secrets.signingKeyPem) missing.push(`${cfg.gmgn.signing_key_env} not set`);
  if (!secrets.walletAddress) missing.push(`${cfg.gmgn.wallet_address_env} not set`);
  return missing;
}
