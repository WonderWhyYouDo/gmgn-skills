import type { Mode } from "../config.js";
import type { Position, Protection } from "../state/types.js";

export interface Fill {
  ok: boolean;
  /** tokens bought (buy) or sold (sell), human units, positive */
  tokens: number;
  /** SOL spent (buy) or received (sell), net of fees, positive */
  sol: number;
  priceUsd: number;
  orderId?: string;
  tx?: string;
  slippagePct?: number;
  error?: string;
  /** live only: the order outcome could not be confirmed; reconcile before doing anything else */
  unknown?: boolean;
  notes?: string[];
}

export interface BuyResult {
  fill: Fill;
  protection: Protection;
  strategyOrderId?: string;
  strategyOrderType?: string;
  fallbackStopOrderId?: string;
  notes: string[];
}

export interface Reconciliation {
  tokens: number;
  /** condition sub-orders GMGN reports as executed, e.g. ["tp1", "loss_stop"] */
  serverFired: string[];
  /** true when the server-side strategy is no longer running */
  serverStopped: boolean;
  notes: string[];
}

/**
 * Paper and live share this interface, so a dry run exercises exactly the same bot logic
 * with real GMGN market data and simulated execution.
 */
export interface Executor {
  readonly mode: Mode;
  balanceSol(): Promise<number>;
  buy(mint: string, sizeSol: number, markPriceUsd: number, solUsd: number): Promise<BuyResult>;
  /** sell `fraction` of the tokens currently held, trying each slippage step in order */
  sell(pos: Position, fraction: number, markPriceUsd: number, slippageLadderPct: number[]): Promise<Fill>;
  /** live: cancel server-side orders before a local full exit so nothing double-sells */
  cancelServerOrders(pos: Position): Promise<string[]>;
  /** live: read the real token balance and what GMGN's server-side orders did */
  reconcile(pos: Position): Promise<Reconciliation | undefined>;
  nonBotHoldings(botMints: string[]): Promise<string[]>;
}
