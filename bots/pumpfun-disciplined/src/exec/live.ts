import type { BotConfig } from "../config.js";
import { describeError, GmgnApi, ORDER_DONE_BAD, ORDER_DONE_OK, type OrderStatus } from "../gmgn/api.js";
import { buildConditionOrders } from "../exits/plan.js";
import type { Position } from "../state/types.js";
import { LAMPORTS_PER_SOL, SOL_MINT, sleep, solToLamports } from "../util/num.js";
import type { BuyResult, Executor, Fill, Reconciliation } from "./types.js";

const ORDER_TIMEOUT_MS = 45_000;
const ORDER_POLL_MS = 2_000;
/** GMGN business error for insufficient token balance; repeating it trips GMGN's error limiter. */
const INSUFFICIENT_BALANCE = "40003701";

/**
 * Live executor on the GMGN OpenAPI. Only constructed when every live lock is satisfied.
 * Never re-sends an order whose outcome is unknown: it reconciles balances first.
 */
export class LiveExecutor implements Executor {
  readonly mode = "live" as const;

  constructor(
    private readonly cfg: BotConfig,
    private readonly api: GmgnApi,
    private readonly wallet: string,
    private readonly log: (event: string, details: Record<string, unknown>) => void,
  ) {}

  private fees() {
    return { priorityFeeSol: this.cfg.gmgn.priority_fee_sol, tipFeeSol: this.cfg.gmgn.tip_fee_sol, antiMev: this.cfg.gmgn.anti_mev };
  }

  async balanceSol(): Promise<number> {
    return this.api.solBalance(this.wallet);
  }

  private async waitForOrder(orderId: string, first: OrderStatus): Promise<OrderStatus | undefined> {
    let s = first;
    const deadline = Date.now() + ORDER_TIMEOUT_MS;
    while (!ORDER_DONE_OK.has(s.status) && !ORDER_DONE_BAD.has(s.status)) {
      if (Date.now() > deadline) return undefined;
      await sleep(ORDER_POLL_MS);
      try {
        s = { ...(await this.api.orderStatus(orderId)), strategyOrderId: s.strategyOrderId ?? undefined };
      } catch (err) {
        this.log("order_poll_error", { orderId, error: describeError(err).message });
      }
    }
    return s;
  }

  async buy(mint: string, sizeSol: number, markPriceUsd: number): Promise<BuyResult> {
    const notes: string[] = [];
    const conditionOrders = this.cfg.exits.server_side_orders ? buildConditionOrders(this.cfg) : undefined;
    let first: OrderStatus;
    try {
      first = await this.api.swap({
        wallet: this.wallet,
        inputToken: SOL_MINT,
        outputToken: mint,
        amountRaw: solToLamports(sizeSol),
        slippagePct: this.cfg.gmgn.buy_slippage_pct,
        conditionOrders,
        ...this.fees(),
      });
    } catch (err) {
      // A thrown swap may still have reached GMGN. Check the chain before calling it a failure.
      const bal = await this.api.tokenBalance(this.wallet, mint).catch(() => 0);
      if (bal > 0) {
        notes.push("swap_threw_but_tokens_arrived");
        return this.protect(mint, { ok: true, tokens: bal, sol: sizeSol, priceUsd: markPriceUsd, unknown: true }, undefined, notes);
      }
      return { fill: { ok: false, tokens: 0, sol: 0, priceUsd: 0, error: describeError(err).message }, protection: "local_only", notes };
    }

    const final = await this.waitForOrder(first.orderId, first);
    if (!final) {
      const bal = await this.api.tokenBalance(this.wallet, mint).catch(() => 0);
      if (bal > 0) {
        notes.push("order_status_timeout_tokens_arrived");
        return this.protect(mint, { ok: true, tokens: bal, sol: sizeSol, priceUsd: markPriceUsd, orderId: first.orderId, unknown: true }, first.strategyOrderId, notes);
      }
      return { fill: { ok: false, tokens: 0, sol: 0, priceUsd: 0, orderId: first.orderId, unknown: true, error: "order status unknown" }, protection: "local_only", notes };
    }
    if (ORDER_DONE_BAD.has(final.status)) {
      return { fill: { ok: false, tokens: 0, sol: 0, priceUsd: 0, orderId: final.orderId, tx: final.hash, error: `${final.status} ${final.errorCode ?? ""} ${final.errorStatus ?? ""}`.trim() }, protection: "local_only", notes };
    }
    const tokens = final.outputAmount ? Number(final.outputAmount) / 10 ** (final.outputDecimals ?? 6) : await this.api.tokenBalance(this.wallet, mint);
    const solIn = final.inputAmount ? Number(final.inputAmount) / LAMPORTS_PER_SOL : sizeSol;
    const fill: Fill = {
      ok: true,
      tokens,
      sol: solIn + this.cfg.gmgn.priority_fee_sol + this.cfg.gmgn.tip_fee_sol,
      priceUsd: final.priceUsd ?? markPriceUsd,
      orderId: final.orderId,
      tx: final.hash,
    };
    return this.protect(mint, fill, final.strategyOrderId ?? first.strategyOrderId, notes);
  }

  /** Confirm a working server-side stop exists; otherwise place a fallback stop. */
  private async protect(mint: string, fill: Fill, strategyOrderId: string | undefined, notes: string[]): Promise<BuyResult> {
    if (strategyOrderId) {
      try {
        const open = await this.api.strategyOrders(this.wallet, mint);
        const mine = open.find((o) => o.orderId === strategyOrderId);
        if (mine && mine.status !== "closed" && mine.strategyStatus !== "stopped") {
          notes.push(`server_orders_live(slippage_reported=${mine.slippage ?? "?"})`);
          return { fill, protection: "server", strategyOrderId, strategyOrderType: mine.orderType, notes };
        }
        notes.push("server_orders_not_found_running");
      } catch (err) {
        notes.push(`server_orders_check_failed(${describeError(err).message})`);
      }
    } else if (this.cfg.exits.server_side_orders) {
      notes.push("strategy_creation_failed_best_effort");
    }
    // Fallback: a stand-alone server-side stop for 100% at the hard-stop level.
    try {
      const ladder = this.cfg.exits.exit_slippage_ladder_pct;
      const id = await this.api.createStopLoss({
        wallet: this.wallet,
        mint,
        checkPriceUsd: fill.priceUsd * (1 + this.cfg.exits.hard_stop_pct / 100),
        slippagePct: ladder[ladder.length - 1]!,
        ...this.fees(),
      });
      if (id) {
        notes.push("fallback_stop_placed");
        return { fill, protection: "fallback_stop", fallbackStopOrderId: id, strategyOrderId, notes };
      }
    } catch (err) {
      notes.push(`fallback_stop_failed(${describeError(err).message})`);
    }
    return { fill, protection: "local_only", strategyOrderId, notes };
  }

  async sell(pos: Position, fraction: number, markPriceUsd: number, slippageLadderPct: number[]): Promise<Fill> {
    const before = pos.tokens;
    let lastError = "";
    for (const slip of slippageLadderPct) {
      let first: OrderStatus;
      try {
        first = await this.api.swap({
          wallet: this.wallet,
          inputToken: pos.mint,
          outputToken: SOL_MINT,
          percent: Math.min(100, fraction * 100),
          slippagePct: slip,
          ...this.fees(),
        });
      } catch (err) {
        const info = describeError(err);
        lastError = info.message;
        if (String(info.apiCode) === INSUFFICIENT_BALANCE) break;
        if (info.apiError?.startsWith("RATE_LIMIT")) break; // never hammer swap during a ban
        continue;
      }
      const final = await this.waitForOrder(first.orderId, first);
      if (final && ORDER_DONE_OK.has(final.status)) {
        const sold = final.inputAmount ? Number(final.inputAmount) / 10 ** (final.inputDecimals ?? 6) : before * fraction;
        const solOut = final.outputAmount ? Number(final.outputAmount) / LAMPORTS_PER_SOL : (sold * markPriceUsd) / pos.solUsdAtEntry;
        return {
          ok: true,
          tokens: sold,
          sol: Math.max(0, solOut - this.cfg.gmgn.priority_fee_sol - this.cfg.gmgn.tip_fee_sol),
          priceUsd: final.priceUsd ?? markPriceUsd,
          orderId: final.orderId,
          tx: final.hash,
          slippagePct: slip,
        };
      }
      if (!final) {
        // Unknown outcome: look at the chain instead of re-sending.
        const now = await this.api.tokenBalance(this.wallet, pos.mint).catch(() => before);
        if (now < before) {
          const sold = before - now;
          return { ok: true, tokens: sold, sol: (sold * markPriceUsd) / pos.solUsdAtEntry, priceUsd: markPriceUsd, orderId: first.orderId, slippagePct: slip, unknown: true, notes: ["proceeds_estimated"] };
        }
        return { ok: false, tokens: 0, sol: 0, priceUsd: 0, orderId: first.orderId, unknown: true, error: "sell status unknown" };
      }
      lastError = `${final.status} ${final.errorCode ?? ""} ${final.errorStatus ?? ""}`.trim();
      this.log("sell_attempt_failed", { mint: pos.mint, slippage: slip, error: lastError });
      if (final.errorCode === INSUFFICIENT_BALANCE) break;
    }
    return { ok: false, tokens: 0, sol: 0, priceUsd: 0, error: lastError || "all slippage steps failed" };
  }

  async cancelServerOrders(pos: Position): Promise<string[]> {
    const errors: string[] = [];
    if (pos.strategyOrderId) {
      await this.api.cancelStrategy(this.wallet, pos.strategyOrderId, pos.strategyOrderType ?? "").catch((e) => errors.push(`strategy:${describeError(e).message}`));
    }
    if (pos.fallbackStopOrderId) {
      await this.api.cancelStrategy(this.wallet, pos.fallbackStopOrderId, "limit_order").catch((e) => errors.push(`fallback:${describeError(e).message}`));
    }
    return errors;
  }

  async reconcile(pos: Position): Promise<Reconciliation> {
    const notes: string[] = [];
    const tokens = await this.api.tokenBalance(this.wallet, pos.mint);
    const serverFired: string[] = [];
    let serverStopped = false;
    if (pos.strategyOrderId) {
      try {
        const open = await this.api.strategyOrders(this.wallet, pos.mint);
        const mine = open.find((o) => o.orderId === pos.strategyOrderId);
        if (!mine) serverStopped = true;
        else {
          if (mine.strategyStatus === "stopped" || mine.status === "closed") serverStopped = true;
          for (const c of mine.conditions) {
            if (c.status !== "success") continue;
            serverFired.push(classifyCondition(c.orderType, c.priceScale, this.cfg));
          }
        }
      } catch (err) {
        notes.push(`strategy_list_failed(${describeError(err).message})`);
      }
    }
    return { tokens, serverFired, serverStopped, notes };
  }

  async nonBotHoldings(botMints: string[]): Promise<string[]> {
    const h = await this.api.holdings(this.wallet, this.cfg.position.non_bot_holding_dust_usd);
    return h.filter((x) => !botMints.includes(x.mint)).map((x) => x.symbol || x.mint);
  }
}

export function classifyCondition(orderType: string, priceScale: string | undefined, cfg: BotConfig): string {
  const scale = Number(priceScale);
  if (orderType === "profit_stop") {
    if (Math.abs(scale - cfg.exits.tp1_pct) < 0.01) return "tp1";
    if (Math.abs(scale - (cfg.exits.tp2_multiple - 1) * 100) < 0.01) return "tp2";
    return `profit_stop(${priceScale})`;
  }
  if (orderType === "loss_stop") return "hard_stop";
  if (orderType === "profit_stop_trace") return "trail_stop";
  return orderType;
}
