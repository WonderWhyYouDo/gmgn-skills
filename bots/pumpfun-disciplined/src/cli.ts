import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Alerts } from "./alerts.js";
import { Bot } from "./bot.js";
import { ConfigError, liveLocks, loadConfig, readSecrets, type BotConfig } from "./config.js";
import { worstTrailExitMultiple } from "./exits/plan.js";
import { LiveExecutor } from "./exec/live.js";
import { PaperExecutor } from "./exec/paper.js";
import type { Executor } from "./exec/types.js";
import { describeError, GmgnApi } from "./gmgn/api.js";
import { freshLedger, rollLedger } from "./risk/risk.js";
import { CsvLog, DECISION_COLUMNS, loadState, saveState, TRADE_COLUMNS } from "./state/store.js";
import type { BotState } from "./state/types.js";
import { dayKey } from "./util/num.js";

const USAGE = `pumpfun-disciplined-bot

Usage: npm run bot -- <command> [--config config/pumpfun-bot.yaml]

Commands:
  run       start the bot (paper unless every live lock is satisfied)
  doctor    check config, secrets (presence only), live locks and GMGN connectivity
  status    print state: mode, open position, today's P&L and trade count
  report    summarize trades.csv (closed trades, win rate, P&L)
  kill      create the kill-switch file (halts new entries; flattens if configured)
  unkill    remove the kill-switch file
`;

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

function initialState(cfg: BotConfig, nowMs: number): BotState {
  return {
    version: 1,
    mode: cfg.mode,
    ledger: freshLedger(dayKey(nowMs, cfg.risk.day_boundary_timezone)),
    balanceSol: cfg.paper.starting_balance_sol,
    closedPositions: 0,
  };
}

/** Warnings about parameters the operator still has to confirm. Printed by doctor and at start. */
export function configWarnings(cfg: BotConfig): string[] {
  const w: string[] = [];
  if (cfg.universe.dev_hold_pct_max === 0 && cfg.universe.skip_if_dev_sold) {
    w.push("dev rules: dev_hold_pct_max=0 together with skip_if_dev_sold=true rejects every token whose dev bought at launch (they either still hold >0% or have sold). Watch the 'dev_holds' / 'dev_sold' skip counts in decisions.csv and decide which rule you want.");
  }
  const worst = worstTrailExitMultiple(cfg);
  if (worst < 1) w.push(`trailing exit can fire at ${worst.toFixed(2)}x entry (below breakeven) on the server; only the local breakeven stop covers the gap.`);
  if (cfg.exits.tp1_pct !== 50 || cfg.exits.tp1_sell_fraction !== 0.5) w.push(`TP1 differs from the handoff default (+50%, sell 50%): +${cfg.exits.tp1_pct}%, sell ${cfg.exits.tp1_sell_fraction * 100}%.`);
  if (cfg.exits.exit_slippage_ladder_pct[0]! > 5) w.push("first exit slippage step is above the handoff's 5% cap.");
  w.push(`CONFIRM before live: time_stop_minutes=${cfg.exits.time_stop_minutes}, daily_loss_cap_sol=${cfg.risk.daily_loss_cap_sol}, kill_switch_daily_loss_sol=${cfg.risk.kill_switch_daily_loss_sol}, max_trades_per_day=${cfg.risk.max_trades_per_day}, exit_slippage_ladder_pct=[${cfg.exits.exit_slippage_ladder_pct.join(",")}], tp2_enabled=${cfg.exits.tp2_enabled}, buy_slippage_pct=${cfg.gmgn.buy_slippage_pct}, fees=${cfg.gmgn.priority_fee_sol}+${cfg.gmgn.tip_fee_sol} SOL.`);
  return w;
}

async function main() {
  const cmd = process.argv[2];
  const cfgPath = arg("config", "config/pumpfun-bot.yaml");
  if (!cmd || cmd === "help" || cmd === "--help") {
    console.log(USAGE);
    return;
  }
  let cfg: BotConfig;
  try {
    cfg = loadConfig(cfgPath);
  } catch (err) {
    console.error(err instanceof ConfigError ? `config invalid:\n${err.message}` : `cannot read config: ${describeError(err).message}`);
    process.exitCode = 1;
    return;
  }
  const secrets = readSecrets(cfg);

  if (cmd === "kill") {
    mkdirSync(dirname(cfg.risk.kill_switch_file), { recursive: true });
    writeFileSync(cfg.risk.kill_switch_file, `killed ${new Date().toISOString()}\n`);
    console.log(`kill switch ON (${cfg.risk.kill_switch_file}). Policy: ${cfg.risk.kill_switch_on_trip}`);
    return;
  }
  if (cmd === "unkill") {
    rmSync(cfg.risk.kill_switch_file, { force: true });
    console.log("kill switch file removed (env flag and a tripped daily kill still apply)");
    return;
  }
  if (cmd === "status") {
    const s = loadState(cfg.logging.state_file);
    if (!s) return console.log("no state yet");
    const ledger = rollLedger(s.ledger, Date.now(), cfg);
    console.log(JSON.stringify({ mode: s.mode, balanceSol: s.balanceSol, today: ledger, position: s.position ?? null, closedPositions: s.closedPositions, killFile: existsSync(cfg.risk.kill_switch_file) }, null, 2));
    return;
  }
  if (cmd === "report") return report(cfg);

  if (cmd === "doctor") {
    console.log(`config OK (${cfgPath}), mode=${cfg.mode}, plan=${cfg.gmgn.plan}`);
    for (const [k, v] of Object.entries({ [cfg.gmgn.api_key_env]: secrets.apiKey, [cfg.gmgn.signing_key_env]: secrets.signingKeyPem, [cfg.gmgn.wallet_address_env]: secrets.walletAddress })) {
      console.log(`  ${k}: ${v ? "set" : "NOT SET"}`);
    }
    const locks = liveLocks(cfg, secrets);
    console.log(locks.length ? `live trading: LOCKED\n  - ${locks.join("\n  - ")}` : "live trading: all locks satisfied");
    for (const w of configWarnings(cfg)) console.log(`warning: ${w}`);
    if (!secrets.apiKey) return console.log("skipping GMGN connectivity check (no API key)");
    const api = new GmgnApi(cfg, secrets);
    try {
      const rows = await api.trenches({ types: ["new_creation"], platforms: ["Pump.fun"], limit: 5 });
      console.log(`GMGN trenches OK: ${rows.length} new pump.fun tokens`);
    } catch (err) {
      console.log(`GMGN trenches FAILED: ${describeError(err).message}`);
    }
    if (secrets.walletAddress) {
      try {
        console.log(`bot wallet SOL balance: ${await api.solBalance(secrets.walletAddress)}`);
      } catch (err) {
        console.log(`SOL balance read FAILED: ${describeError(err).message}`);
      }
    }
    return;
  }

  if (cmd !== "run") {
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }

  const locks = liveLocks(cfg, secrets);
  const goLive = cfg.mode === "live" && locks.length === 0;
  if (cfg.mode === "live" && !goLive) {
    console.error(`mode is live but live trading is locked:\n  - ${locks.join("\n  - ")}\nRefusing to start. Fix the above or set mode: paper.`);
    process.exitCode = 1;
    return;
  }
  if (!secrets.apiKey) {
    console.error(`${cfg.gmgn.api_key_env} is required even in paper mode (real market data).`);
    process.exitCode = 1;
    return;
  }

  let state = loadState(cfg.logging.state_file) ?? initialState(cfg, Date.now());
  if (state.mode !== cfg.mode) {
    if (state.position) {
      console.error(`state file has an open ${state.mode} position; finish it in ${state.mode} mode before switching.`);
      process.exitCode = 1;
      return;
    }
    state = { ...initialState(cfg, Date.now()), ledger: state.ledger };
  }
  saveState(cfg.logging.state_file, state);

  const secretList = [secrets.apiKey, secrets.signingKeyPem];
  const alerts = new Alerts(cfg.logging.alerts_log, secretList);
  const decisions = new CsvLog(cfg.logging.decisions_csv, DECISION_COLUMNS, secretList);
  const trades = new CsvLog(cfg.logging.trades_csv, TRADE_COLUMNS, secretList);
  const api = new GmgnApi(cfg, secrets);
  const exec: Executor = goLive
    ? new LiveExecutor(cfg, api, secrets.walletAddress!, (event, details) => decisions.write({ ts: new Date().toISOString(), mode: cfg.mode, stage: "exec", outcome: event, details }))
    : new PaperExecutor(cfg, state.balanceSol, (b) => (state.balanceSol = b));

  for (const w of configWarnings(cfg)) console.warn(`warning: ${w}`);
  const bot = new Bot({ cfg, api, exec, state, decisions, trades, alerts });
  const ac = new AbortController();
  process.on("SIGINT", () => ac.abort());
  process.on("SIGTERM", () => ac.abort());
  if (state.position) await alerts.send("warn", `recovered open ${state.position.mode} position ${state.position.symbol} (${state.position.status}, protection ${state.position.protection})`);
  await bot.run(ac.signal);
}

function report(cfg: BotConfig) {
  if (!existsSync(cfg.logging.trades_csv)) return console.log("no trades yet");
  const lines = readFileSync(cfg.logging.trades_csv, "utf-8").trim().split("\n");
  const header = lines.shift()!.split(",");
  const iSide = header.indexOf("side");
  const iPnl = header.indexOf("pnl_sol");
  const iReason = header.indexOf("reason");
  const closes = lines.map((l) => l.split(",")).filter((c) => c[iSide] === "close");
  const pnls = closes.map((c) => Number(c[iPnl]));
  const wins = pnls.filter((p) => p > 0).length;
  const byReason = new Map<string, number>();
  for (const c of closes) byReason.set(c[iReason] ?? "", (byReason.get(c[iReason] ?? "") ?? 0) + 1);
  console.log(JSON.stringify({
    closedTrades: closes.length,
    wins,
    winRate: closes.length ? +(wins / closes.length).toFixed(3) : null,
    totalPnlSol: +pnls.reduce((a, b) => a + b, 0).toFixed(6),
    avgPnlSol: closes.length ? +(pnls.reduce((a, b) => a + b, 0) / closes.length).toFixed(6) : null,
    exitsByReason: Object.fromEntries(byReason),
  }, null, 2));
}

main().catch((err) => {
  console.error(`fatal: ${describeError(err).message}`);
  process.exitCode = 1;
});
