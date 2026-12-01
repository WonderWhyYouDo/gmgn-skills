import type { Mode } from "../config.js";

export type PositionStatus = "opening" | "open" | "closing" | "closed" | "unknown";

/** How the open size is protected right now. */
export type Protection = "server" | "fallback_stop" | "local_only";

export interface EntryContext {
  smartWallets: number;
  kolWallets: number;
  whaleWallets: number;
  bundlerWallets: number;
  liquidityUsd: number;
  creatorStatus: string;
  launchpadStatus?: number;
}

export interface Position {
  id: string;
  mint: string;
  symbol: string;
  mode: Mode;
  status: PositionStatus;
  openedAtMs: number;
  entryPriceUsd: number;
  entryMcUsd: number;
  /** SOL spent on the buy including fees */
  costSol: number;
  initialTokens: number;
  /** tokens still held, human units */
  tokens: number;
  peakPriceUsd: number;
  tp1Done: boolean;
  tp2Done: boolean;
  /** SOL received from sells so far, net of fees */
  realizedSol: number;
  /** SOL/USD used for this trade's conversions (paper) and reporting */
  solUsdAtEntry: number;
  /** live: wallet SOL balance just before the buy; P&L at close = balance after - this */
  balanceBeforeBuySol?: number;
  lastPriceUsd: number;
  lastPriceAtMs: number;
  protection: Protection;
  buyOrderId?: string;
  strategyOrderId?: string;
  strategyOrderType?: string;
  fallbackStopOrderId?: string;
  entry: EntryContext;
  /** first time (ms) each watchdog condition was seen, for grace periods */
  watch: Record<string, number>;
  closeReason?: string;
  closedAtMs?: number;
}

export interface DayLedger {
  day: string;
  realizedPnlSol: number;
  entries: number;
  killTripped: boolean;
  killReason?: string;
}

export interface BotState {
  version: 1;
  mode: Mode;
  position?: Position;
  ledger: DayLedger;
  /** paper mode virtual balance; live mode last observed balance */
  balanceSol: number;
  /** what the balance should be given the bot's own flows (live), for unexplained-change alerts */
  expectedBalanceSol?: number;
  closedPositions: number;
}
