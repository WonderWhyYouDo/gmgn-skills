import { existsSync } from "node:fs";
import type { Alerts } from "./alerts.js";
import type { BotConfig } from "./config.js";
import { currentStop, decideExits, detectRedFlags, gapBelowPct, type ExitAction } from "./exits/engine.js";
import type { Executor } from "./exec/types.js";
import { analyst, type AnalystVerdict } from "./filters/analyst.js";
import { entrySignal } from "./filters/entry.js";
import { RunnerRegistry } from "./filters/names.js";
import { scout } from "./filters/scout.js";
import { describeError, type GmgnApi } from "./gmgn/api.js";
import type { Candle, HolderStats, Tick, TokenSnapshot } from "./gmgn/types.js";
import { entryBlockers, recordClose, rollLedger } from "./risk/risk.js";
import { saveState, type CsvLog } from "./state/store.js";
import type { BotState, Position } from "./state/types.js";
import { num, SOL_MINT, sleep } from "./util/num.js";

interface Candidate {
  snap: TokenSnapshot;
  holders: HolderStats;
  candles: Candle[];
  verdict: AnalystVerdict;
}

export interface BotDeps {
  cfg: BotConfig;
  api: GmgnApi;
  exec: Executor;
  state: BotState;
  decisions: CsvLog;
  trades: CsvLog;
  alerts: Alerts;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

const RUNNER_REFRESH_MS = 5 * 60_000;
const SOL_PRICE_TTL_MS = 60_000;
const SELL_RETRY_BACKOFF_MS = 10_000;
const UNKNOWN_BUY_GIVE_UP_MS = 120_000;
const PRICE_FAILS_BEFORE_ALERT = 15;

export class Bot {
  private readonly cfg: BotConfig;
  private readonly api: GmgnApi;
  private readonly exec: Executor;
  private state: BotState;
  private readonly runners = new RunnerRegistry();
  private lastRunnerRefresh = 0;
  private lastScan = 0;
  private lastScoutLog = new Map<string, string>();
  private lastBlockers = "";
  private solUsd = 0;
  private solUsdAt = 0;
  private positionSteps = 0;
  private priceFails = 0;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;

  constructor(private readonly d: BotDeps) {
    this.cfg = d.cfg;
    this.api = d.api;
    this.exec = d.exec;
    this.state = d.state;
    this.env = d.env ?? process.env;
    this.now = d.now ?? Date.now;
  }

  get snapshot(): BotState {
    return this.state;
  }

  private save() {
    saveState(this.cfg.logging.state_file, this.state);
  }

  private decision(stage: string, mint: string, symbol: string, outcome: string, reasons: string[] = [], notes: string[] = [], details?: unknown) {
    this.d.decisions.write({
      ts: new Date(this.now()).toISOString(),
      mode: this.cfg.mode,
      stage,
      mint,
      symbol,
      outcome,
      reasons: reasons.join(";"),
      notes: notes.join(";"),
      details,
    });
  }

  killExternal(): boolean {
    const flag = (this.env[this.cfg.risk.kill_switch_flag_env] ?? "").toLowerCase();
    return flag === "1" || flag === "true" || flag === "yes" || existsSync(this.cfg.risk.kill_switch_file);
  }

  private async solPrice(): Promise<number> {
    if (this.solUsd > 0 && this.now() - this.solUsdAt < SOL_PRICE_TTL_MS) return this.solUsd;
    try {
      const p = await this.api.priceOnly(SOL_MINT);
      if (p.priceUsd > 0) {
        this.solUsd = p.priceUsd;
        this.solUsdAt = this.now();
      }
    } catch (err) {
      this.decision("data", SOL_MINT, "SOL", "sol_price_error", [describeError(err).message]);
    }
    return this.solUsd;
  }

  /** Main loop. Returns when the signal aborts. */
  async run(signal: AbortSignal): Promise<void> {
    await this.d.alerts.send("info", `bot started in ${this.cfg.mode.toUpperCase()} mode`);
    while (!signal.aborted) {
      const started = this.now();
      try {
        await this.step();
      } catch (err) {
        this.decision("loop", "", "", "error", [describeError(err).message]);
        await this.d.alerts.send("warn", `loop error: ${describeError(err).message}`);
      }
      const wait = this.cfg.data.position_loop_seconds * 1000 - (this.now() - started);
      if (wait > 0) await sleep(wait);
    }
    this.save();
    await this.d.alerts.send("info", "bot stopped");
  }

  /** One iteration: manage the open position, or scan for a new one. */
  async step(): Promise<void> {
    const nowMs = this.now();
    const rolled = rollLedger(this.state.ledger, nowMs, this.cfg);
    if (rolled !== this.state.ledger) {
      this.state.ledger = rolled;
      this.save();
    }
    const killed = this.killExternal() || this.state.ledger.killTripped;

    if (this.state.position) {
      if (killed && this.cfg.risk.kill_switch_on_trip === "flatten_all" && this.state.position.status === "open") {
        await this.d.alerts.send("critical", "kill switch: flattening open position");
        await this.applyActions(this.state.position, [{ kind: "sell", fraction: 1, reason: "kill_flatten", triggerPriceUsd: this.state.position.lastPriceUsd, protective: true }], this.state.position.lastPriceUsd);
        return;
      }
      await this.positionStep();
      return;
    }
    if (nowMs - this.lastScan >= this.cfg.data.scan_interval_seconds * 1000) {
      this.lastScan = nowMs;
      await this.scan();
    }
  }

  // ---------------------------------------------------------------- position

  async positionStep(): Promise<void> {
    const pos = this.state.position!;
    const live = this.exec.mode === "live";
    this.positionSteps++;

    if (pos.status === "unknown") {
      await this.resolveUnknownBuy(pos);
      return;
    }

    let priceUsd: number;
    try {
      priceUsd = (await this.api.priceOnly(pos.mint)).priceUsd;
      this.priceFails = 0;
    } catch (err) {
      this.priceFails++;
      if (this.priceFails === PRICE_FAILS_BEFORE_ALERT) {
        await this.d.alerts.send("critical", `no price for ${pos.symbol} for ${this.priceFails} polls (${describeError(err).message}). Protection: ${pos.protection}`);
      }
      return;
    }
    if (!(priceUsd > 0)) return;

    // Red flags need the fuller snapshot; fetch it every 5th step (~10s) to stay inside rate limits.
    let redFlags: string[] = [];
    if (this.positionSteps % 5 === 0) {
      try {
        const snap = await this.api.snapshot(pos.mint);
        redFlags = detectRedFlags(pos.entry, snap, this.cfg);
      } catch (err) {
        this.decision("position", pos.mint, pos.symbol, "snapshot_error", [describeError(err).message]);
      }
    }

    // Live: GMGN's server-side orders may have sold. Read the real balance every 3rd step.
    if (live && this.positionSteps % 3 === 0) {
      const closed = await this.applyReconciliation(pos, priceUsd);
      if (closed) return;
    }

    if (live && pos.protection === "local_only") {
      await this.d.alerts.send("critical", `${pos.symbol}: no working server-side stop. Exiting (always-working-stop rule).`);
      await this.applyActions(pos, [{ kind: "sell", fraction: 1, reason: "no_working_stop", triggerPriceUsd: priceUsd, protective: true }], priceUsd);
      return;
    }

    const decision = decideExits(pos, { nowMs: this.now(), priceUsd, redFlags }, this.cfg, live);
    pos.peakPriceUsd = decision.peakPriceUsd;
    pos.watch = decision.watch;
    pos.lastPriceUsd = priceUsd;
    pos.lastPriceAtMs = this.now();
    if (decision.actions.length) await this.applyActions(pos, decision.actions, priceUsd);
    else if (this.positionSteps % 15 === 0) this.save();
  }

  private async resolveUnknownBuy(pos: Position): Promise<void> {
    const rec = await this.exec.reconcile(pos).catch(() => undefined);
    if (rec && rec.tokens > 0) {
      pos.status = "open";
      pos.tokens = rec.tokens;
      pos.initialTokens = rec.tokens;
      await this.d.alerts.send("warn", `${pos.symbol}: buy confirmed by balance (${rec.tokens} tokens) after an unknown order status`);
      this.save();
      return;
    }
    if (this.now() - pos.openedAtMs > UNKNOWN_BUY_GIVE_UP_MS) {
      await this.d.alerts.send("critical", `${pos.symbol}: buy outcome still unknown after ${UNKNOWN_BUY_GIVE_UP_MS / 1000}s and no tokens in wallet. Treating as not filled. Check the wallet.`);
      await this.closePosition(pos, "buy_not_filled");
    }
  }

  /** Returns true when the position closed because the server sold everything. */
  private async applyReconciliation(pos: Position, priceUsd: number): Promise<boolean> {
    let rec;
    try {
      rec = await this.exec.reconcile(pos);
    } catch (err) {
      this.decision("position", pos.mint, pos.symbol, "reconcile_error", [describeError(err).message]);
      return false;
    }
    if (!rec) return false;
    if (rec.tokens > pos.tokens * 1.02) {
      await this.d.alerts.send("warn", `${pos.symbol}: token balance rose unexpectedly (${pos.tokens} -> ${rec.tokens})`);
      pos.tokens = rec.tokens;
    }
    if (rec.tokens < pos.tokens * 0.98) {
      const sold = pos.tokens - rec.tokens;
      const estSol = (sold * priceUsd) / pos.solUsdAtEntry;
      const fired = rec.serverFired.filter((f) => !(f === "tp1" && pos.tp1Done) && !(f === "tp2" && pos.tp2Done));
      // A partial server-side sell with tokens left can only be a take-profit; the first one is TP1.
      if (fired.includes("tp1") || (rec.tokens > 0 && !pos.tp1Done)) pos.tp1Done = true;
      if (fired.includes("tp2")) pos.tp2Done = true;
      pos.tokens = rec.tokens;
      pos.realizedSol += estSol;
      this.d.trades.write({
        ts: new Date(this.now()).toISOString(), mode: this.cfg.mode, position_id: pos.id, mint: pos.mint, symbol: pos.symbol,
        side: "sell", reason: `server:${fired.join("+") || "unknown"}`, tokens: sold, sol: estSol, price_usd: priceUsd, notes: "proceeds_estimated_from_mark",
      });
      await this.d.alerts.send("info", `SELL (GMGN server order ${fired.join("+") || "?"}) ${pos.symbol}: ${sold.toFixed(0)} tokens ~${estSol.toFixed(4)} SOL`);
    }
    if (rec.tokens <= pos.initialTokens * 0.001) {
      await this.closePosition(pos, `server:${rec.serverFired.join("+") || "sold"}`);
      return true;
    }
    if (rec.serverStopped && pos.protection === "server") {
      await this.d.alerts.send("critical", `${pos.symbol}: GMGN strategy order stopped while tokens remain. Protection now local only.`);
      pos.protection = "local_only";
    }
    this.save();
    return false;
  }

  private async applyActions(pos: Position, actions: ExitAction[], priceUsd: number): Promise<void> {
    const live = this.exec.mode === "live";
    const ladder = this.cfg.exits.exit_slippage_ladder_pct;
    for (const action of actions) {
      if (!this.state.position || pos.tokens <= 0) break;
      if ((pos.watch.sell_retry_after ?? 0) > this.now()) return;

      const gap = gapBelowPct(priceUsd, action.triggerPriceUsd);
      if (action.protective && gap > ladder[0]!) {
        await this.d.alerts.send("critical", `${pos.symbol}: ${action.reason} gapped ${gap.toFixed(1)}% below its trigger (planned ${action.triggerPriceUsd.toPrecision(4)}, now ${priceUsd.toPrecision(4)})`);
        const forced = action.reason.startsWith("red_flag") || action.reason === "time_stop" || action.reason === "kill_flatten" || action.reason === "no_working_stop";
        if (this.cfg.exits.stop_breach_policy === "hold_and_alert" && !forced) {
          this.decision("exit", pos.mint, pos.symbol, "stop_breach_held", [action.reason], [`gap=${gap.toFixed(1)}`]);
          continue;
        }
      }

      if (live && action.reason.startsWith("watchdog:tp")) {
        const rec = await this.exec.reconcile(pos).catch(() => undefined);
        if (rec && rec.tokens < pos.tokens * 0.98) {
          await this.applyReconciliation(pos, priceUsd);
          continue; // the server already took the profit
        }
      }
      if (live && action.fraction >= 1) {
        const errs = await this.exec.cancelServerOrders(pos);
        if (errs.length) this.decision("exit", pos.mint, pos.symbol, "cancel_server_orders_error", errs);
      }

      const fill = await this.exec.sell(pos, action.fraction, priceUsd, ladder);
      if (!fill.ok) {
        pos.watch.sell_retry_after = this.now() + SELL_RETRY_BACKOFF_MS;
        this.decision("exit", pos.mint, pos.symbol, "sell_failed", [action.reason, fill.error ?? ""]);
        await this.d.alerts.send("critical", `SELL FAILED ${pos.symbol} (${action.reason}): ${fill.error ?? "unknown"}. Will retry in ${SELL_RETRY_BACKOFF_MS / 1000}s.`);
        this.save();
        return;
      }
      delete pos.watch.sell_retry_after;
      pos.tokens = Math.max(0, pos.tokens - fill.tokens);
      pos.realizedSol += fill.sol;
      if (action.reason.endsWith("tp1")) pos.tp1Done = true;
      if (action.reason.endsWith("tp2")) pos.tp2Done = true;
      this.d.trades.write({
        ts: new Date(this.now()).toISOString(), mode: this.cfg.mode, position_id: pos.id, mint: pos.mint, symbol: pos.symbol,
        side: "sell", reason: action.reason, fraction: action.fraction, tokens: fill.tokens, sol: fill.sol, price_usd: fill.priceUsd,
        trigger_usd: action.triggerPriceUsd, gap_pct: gap.toFixed(2), order_id: fill.orderId, tx: fill.tx, notes: (fill.notes ?? []).join(";"),
      });
      const stop = currentStop(pos, pos.peakPriceUsd, this.cfg);
      await this.d.alerts.send("info", `SELL ${pos.symbol} ${(action.fraction * 100).toFixed(0)}% (${action.reason}) +${fill.sol.toFixed(4)} SOL. Working stop now ${stop.source} @ ${stop.priceUsd.toPrecision(4)}`);
      if (pos.tokens <= pos.initialTokens * 0.001 || action.fraction >= 1) {
        await this.closePosition(pos, action.reason);
        return;
      }
    }
    this.save();
  }

  private async closePosition(pos: Position, reason: string): Promise<void> {
    let pnl = pos.realizedSol - pos.costSol;
    if (this.exec.mode === "live" && pos.balanceBeforeBuySol !== undefined) {
      try {
        const bal = await this.exec.balanceSol();
        pnl = bal - pos.balanceBeforeBuySol;
        this.state.balanceSol = bal;
        this.state.expectedBalanceSol = bal;
      } catch {
        // keep the estimate
      }
    } else {
      this.state.balanceSol = await this.exec.balanceSol();
    }
    pos.status = "closed";
    pos.closeReason = reason;
    pos.closedAtMs = this.now();
    const wasKilled = this.state.ledger.killTripped;
    this.state.ledger = recordClose(this.state.ledger, pnl, this.cfg);
    this.state.closedPositions++;
    this.state.position = undefined;
    this.d.trades.write({
      ts: new Date(this.now()).toISOString(), mode: this.cfg.mode, position_id: pos.id, mint: pos.mint, symbol: pos.symbol,
      side: "close", reason, sol: pos.realizedSol, pnl_sol: pnl.toFixed(6),
      notes: `tp1=${pos.tp1Done};tp2=${pos.tp2Done};peak_x=${(pos.peakPriceUsd / pos.entryPriceUsd).toFixed(2)};held_min=${((this.now() - pos.openedAtMs) / 60000).toFixed(1)}`,
    });
    this.save();
    await this.d.alerts.send(pnl >= 0 ? "info" : "warn", `CLOSED ${pos.symbol} (${reason}) P&L ${pnl >= 0 ? "+" : ""}${pnl.toFixed(4)} SOL. Day: ${this.state.ledger.realizedPnlSol.toFixed(4)} SOL, ${this.state.ledger.entries} trades`);
    if (!wasKilled && this.state.ledger.killTripped) await this.d.alerts.send("critical", `KILL SWITCH TRIPPED: ${this.state.ledger.killReason}`);
  }

  // ---------------------------------------------------------------- scanning

  async scan(): Promise<void> {
    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const live = this.exec.mode === "live";

    let balance: number;
    try {
      balance = await this.exec.balanceSol();
    } catch (err) {
      this.decision("risk", "", "", "balance_error", [describeError(err).message]);
      return;
    }
    if (live) {
      const exp = this.state.expectedBalanceSol;
      if (exp !== undefined && Math.abs(balance - exp) > this.cfg.risk.unexplained_balance_tolerance_sol) {
        await this.d.alerts.send("warn", `unexplained SOL balance change: expected ${exp.toFixed(4)}, found ${balance.toFixed(4)}`);
      }
      this.state.expectedBalanceSol = balance;
    }
    this.state.balanceSol = balance;

    let nonBot: string[] = [];
    if (live && this.cfg.position.block_if_non_bot_holdings) {
      nonBot = await this.exec.nonBotHoldings([]).catch(() => ["holdings_check_failed"]);
    }
    const blockers = entryBlockers(this.state.ledger, { nowMs, balanceSol: balance, hasOpenPosition: !!this.state.position, nonBotHoldings: nonBot, killSwitchExternal: this.killExternal() }, this.cfg);
    const key = blockers.join(";");
    if (blockers.length) {
      if (key !== this.lastBlockers) {
        this.decision("risk", "", "", "entries_blocked", blockers);
        if (blockers.some((b) => b.startsWith("kill_switch") || b.startsWith("daily_loss"))) await this.d.alerts.send("warn", `new entries halted: ${key}`);
      }
      this.lastBlockers = key;
      return;
    }
    this.lastBlockers = "";

    if (nowMs - this.lastRunnerRefresh >= RUNNER_REFRESH_MS) {
      this.lastRunnerRefresh = nowMs;
      try {
        const ran = await this.api.trenches({ types: ["near_completion", "completed"], minMc: this.cfg.universe.runner_mc_usd, limit: 80 });
        for (const r of ran) this.runners.add(r.address, r.symbol, r.name, nowMs);
      } catch (err) {
        this.decision("data", "", "", "runner_refresh_error", [describeError(err).message]);
      }
    }

    const u = this.cfg.universe;
    const rows = await this.api.trenches({
      types: ["new_creation", "near_completion", "completed"],
      platforms: ["Pump.fun"],
      minMc: u.entry_mc_min_usd,
      maxMc: u.entry_mc_max_usd,
      limit: this.cfg.data.trenches_limit,
    });
    const scouted = rows.map((t) => ({ t, v: scout(t, nowSec, this.cfg, this.runners) }));
    for (const { t, v } of scouted) {
      const sig = `${v.pass}|${v.reasons.join(";")}`;
      if (this.lastScoutLog.get(t.address) === sig) continue;
      this.lastScoutLog.set(t.address, sig);
      this.decision("scout", t.address, t.symbol, v.pass ? "pass" : "skip", v.reasons, v.notes, { mc: Math.round(t.mcUsd), holders: t.holders, age_s: nowSec - t.createdTs, score: v.score.toFixed(2) });
    }
    if (this.lastScoutLog.size > 5000) this.lastScoutLog.clear();

    const shortlist = scouted.filter((s) => s.v.pass).sort((a, b) => b.v.score - a.v.score).slice(0, this.cfg.data.max_candidates_to_analyst);
    const candidates: Candidate[] = [];
    for (const { t } of shortlist) {
      try {
        const snap = await this.api.snapshot(t.address);
        const holders = await this.api.holders(t.address, snap.creatorAddress);
        const candles = await this.api.kline(t.address, "1m", Math.max(0, snap.createdTs || t.createdTs) - 60, nowSec);
        const verdict = analyst({ snap, holders, candles, prevHolders: t.holders, nowSec }, this.cfg);
        this.decision("analyst", t.address, t.symbol, verdict.pass ? "pass" : "skip", verdict.reasons, verdict.notes, {
          mc: Math.round(snap.mcUsd), bundler: snap.bundlerPct?.toFixed(1), tier: verdict.bundlerTier, top10: holders.top10PctExPool.toFixed(1),
          snipers: holders.sniperHoldPct.toFixed(1), vol5m: Math.round(snap.vol5mUsd), smart: snap.smartWallets + snap.kolWallets,
        });
        if (verdict.pass) candidates.push({ snap, holders, candles, verdict });
      } catch (err) {
        this.decision("analyst", t.address, t.symbol, "error", [describeError(err).message]);
      }
    }

    candidates.sort((a, b) => b.verdict.score - a.verdict.score);
    for (const c of candidates) {
      if (await this.watchAndMaybeEnter(c)) return;
    }
  }

  /** Watch one candidate for a pullback entry. Returns true when a position was opened. */
  private async watchAndMaybeEnter(c: Candidate): Promise<boolean> {
    const e = this.cfg.entry;
    const start = this.now();
    const ticks: Tick[] = [];
    let last = "";
    while (this.now() - start < e.watch_seconds * 1000) {
      if (this.killExternal()) {
        this.decision("entry", c.snap.address, c.snap.symbol, "abort", ["kill_switch"]);
        return false;
      }
      try {
        const p = await this.api.priceOnly(c.snap.address);
        const price = ((p.raw as Record<string, unknown>)?.price ?? {}) as Record<string, unknown>;
        ticks.push({ tMs: this.now(), price: p.priceUsd });
        const buysStrong = num(price.buy_volume_1m, 0) >= num(price.sell_volume_1m, 0);
        const sig = entrySignal(ticks, this.now(), this.cfg, buysStrong);
        last = sig.reason;
        if (sig.go) return this.preBuyAndEnter(c, sig.reason);
      } catch (err) {
        last = `price_error:${describeError(err).message}`;
      }
      await sleep(e.tick_seconds * 1000);
    }
    this.decision("entry", c.snap.address, c.snap.symbol, "no_entry", [`watch_timeout(last=${last})`]);
    return false;
  }

  private async preBuyAndEnter(c: Candidate, entryReason: string): Promise<boolean> {
    const nowMs = this.now();
    // Re-check everything that must not be cached: bundler %, dev, mint/freeze, MC, liquidity, holders.
    const snap = await this.api.snapshot(c.snap.address);
    const holders = await this.api.holders(c.snap.address, snap.creatorAddress);
    const verdict = analyst({ snap, holders, candles: c.candles, prevHolders: c.snap.holders, nowSec: Math.floor(nowMs / 1000) }, this.cfg);
    if (!verdict.pass) {
      this.decision("prebuy", snap.address, snap.symbol, "reject", verdict.reasons, verdict.notes);
      return false;
    }
    const balance = await this.exec.balanceSol();
    const nonBot = this.exec.mode === "live" && this.cfg.position.block_if_non_bot_holdings ? await this.exec.nonBotHoldings([]) : [];
    const blockers = entryBlockers(this.state.ledger, { nowMs, balanceSol: balance, hasOpenPosition: !!this.state.position, nonBotHoldings: nonBot, killSwitchExternal: this.killExternal() }, this.cfg);
    if (blockers.length) {
      this.decision("prebuy", snap.address, snap.symbol, "blocked", blockers);
      return false;
    }

    const solUsd = await this.solPrice();
    if (!(solUsd > 0)) {
      this.decision("prebuy", snap.address, snap.symbol, "blocked", ["no_sol_price"]);
      return false;
    }
    const size = this.cfg.position.buy_size_sol;
    this.state.ledger.entries++;
    this.save();
    const res = await this.exec.buy(snap.address, size, snap.priceUsd, solUsd);
    if (!res.fill.ok && !res.fill.unknown) {
      this.decision("buy", snap.address, snap.symbol, "failed", [res.fill.error ?? ""], res.notes);
      await this.d.alerts.send("warn", `BUY FAILED ${snap.symbol}: ${res.fill.error ?? "unknown"}`);
      return false;
    }

    const id = `${snap.address.slice(0, 6)}-${nowMs}`;
    const pos: Position = {
      id,
      mint: snap.address,
      symbol: snap.symbol,
      mode: this.cfg.mode,
      status: res.fill.ok ? "open" : "unknown",
      openedAtMs: nowMs,
      entryPriceUsd: res.fill.priceUsd || snap.priceUsd,
      entryMcUsd: snap.mcUsd,
      costSol: res.fill.sol || size,
      initialTokens: res.fill.tokens,
      tokens: res.fill.tokens,
      peakPriceUsd: res.fill.priceUsd || snap.priceUsd,
      tp1Done: false,
      tp2Done: false,
      realizedSol: 0,
      solUsdAtEntry: solUsd,
      balanceBeforeBuySol: this.exec.mode === "live" ? balance : undefined,
      lastPriceUsd: snap.priceUsd,
      lastPriceAtMs: nowMs,
      protection: res.protection,
      buyOrderId: res.fill.orderId,
      strategyOrderId: res.strategyOrderId,
      strategyOrderType: res.strategyOrderType,
      fallbackStopOrderId: res.fallbackStopOrderId,
      entry: {
        smartWallets: snap.smartWallets,
        kolWallets: snap.kolWallets,
        whaleWallets: snap.whaleWallets,
        bundlerWallets: snap.bundlerWallets,
        liquidityUsd: snap.liquidityUsd,
        creatorStatus: snap.creatorStatus,
        launchpadStatus: snap.launchpadStatus,
      },
      watch: {},
    };
    this.state.position = pos;
    if (this.exec.mode === "paper") this.state.balanceSol = await this.exec.balanceSol();
    this.save();
    this.d.trades.write({
      ts: new Date(nowMs).toISOString(), mode: this.cfg.mode, position_id: id, mint: pos.mint, symbol: pos.symbol, side: "buy", reason: entryReason,
      fraction: 1, tokens: pos.tokens, sol: pos.costSol, price_usd: pos.entryPriceUsd, order_id: res.fill.orderId, tx: res.fill.tx,
      notes: [`mc=${Math.round(snap.mcUsd)}`, `tier=${verdict.bundlerTier}`, `protection=${res.protection}`, ...res.notes].join(";"),
    });
    const stop = currentStop(pos, pos.peakPriceUsd, this.cfg);
    await this.d.alerts.send(
      res.fill.ok ? "info" : "critical",
      `BUY ${pos.symbol} ${size} SOL at MC $${Math.round(snap.mcUsd)} (${entryReason}). Protection: ${res.protection}. Stop ${stop.source} @ ${stop.priceUsd.toPrecision(4)}, TP1 +${this.cfg.exits.tp1_pct}%${res.fill.ok ? "" : ". ORDER STATUS UNKNOWN, reconciling."}`,
    );
    return true;
  }
}
