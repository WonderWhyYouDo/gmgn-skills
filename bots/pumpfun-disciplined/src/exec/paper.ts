import type { BotConfig } from "../config.js";
import type { Position } from "../state/types.js";
import type { BuyResult, Executor, Fill, Reconciliation } from "./types.js";

/**
 * Paper executor: real GMGN prices, simulated fills. Never sends an order.
 * Fill model per side: price moves against us by slippage_pct_per_side, then fee_pct_per_side
 * comes off the SOL amount; priority + tip fees are charged per transaction.
 * A gap through a stop is NOT smoothed over: the fill uses the observed price, as live would.
 */
export class PaperExecutor implements Executor {
  readonly mode = "paper" as const;

  constructor(
    private readonly cfg: BotConfig,
    private balance: number,
    private readonly onBalance: (b: number) => void,
  ) {}

  private txFee(): number {
    return this.cfg.gmgn.priority_fee_sol + this.cfg.gmgn.tip_fee_sol;
  }

  async balanceSol(): Promise<number> {
    return this.balance;
  }

  async buy(mint: string, sizeSol: number, markPriceUsd: number, solUsd: number): Promise<BuyResult> {
    const p = this.cfg.paper;
    if (!(markPriceUsd > 0) || !(solUsd > 0)) {
      return { fill: { ok: false, tokens: 0, sol: 0, priceUsd: 0, error: "no price" }, protection: "local_only", notes: [] };
    }
    const fillPrice = markPriceUsd * (1 + p.slippage_pct_per_side / 100);
    const solIntoCurve = sizeSol * (1 - p.fee_pct_per_side / 100);
    const tokens = (solIntoCurve * solUsd) / fillPrice;
    const spent = sizeSol + this.txFee();
    this.balance -= spent;
    this.onBalance(this.balance);
    return {
      fill: { ok: true, tokens, sol: spent, priceUsd: fillPrice, orderId: `paper-${mint.slice(0, 6)}-${Date.now()}` },
      // In paper mode the local engine is the enforcer, checked every position_loop_seconds.
      protection: "local_only",
      notes: ["paper_fill"],
    };
  }

  async sell(pos: Position, fraction: number, markPriceUsd: number, slippageLadderPct: number[]): Promise<Fill> {
    const p = this.cfg.paper;
    const tokens = pos.tokens * Math.min(1, Math.max(0, fraction));
    const fillPrice = markPriceUsd * (1 - p.slippage_pct_per_side / 100);
    const gross = (tokens * fillPrice) / pos.solUsdAtEntry;
    const net = Math.max(0, gross * (1 - p.fee_pct_per_side / 100) - this.txFee());
    this.balance += net;
    this.onBalance(this.balance);
    return { ok: true, tokens, sol: net, priceUsd: fillPrice, slippagePct: slippageLadderPct[0], orderId: `paper-sell-${Date.now()}` };
  }

  async cancelServerOrders(): Promise<string[]> {
    return [];
  }

  async reconcile(): Promise<Reconciliation | undefined> {
    return undefined;
  }

  async nonBotHoldings(): Promise<string[]> {
    return [];
  }
}
