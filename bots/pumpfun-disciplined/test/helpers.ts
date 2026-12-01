import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadConfig, type BotConfig } from "../src/config.js";
import type { Candle, HolderStats, TokenSnapshot, TrenchToken } from "../src/gmgn/types.js";
import type { Position } from "../src/state/types.js";

const here = dirname(fileURLToPath(import.meta.url));

/** The shipped config file, so tests exercise the real defaults. */
export function cfg(mutate?: (c: BotConfig) => void): BotConfig {
  const c = loadConfig(join(here, "..", "config", "pumpfun-bot.yaml"));
  mutate?.(c);
  return c;
}

export const NOW_SEC = 1_800_000_000;
export const MINT = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgpump";

export function trench(over: Partial<TrenchToken> = {}): TrenchToken {
  return {
    address: MINT,
    symbol: "GOOD",
    name: "Good Token",
    platform: "Pump.fun",
    exchange: "pump",
    stage: "new_creation",
    mcUsd: 14_000,
    liquidityUsd: 9_000,
    createdTs: NOW_SEC - 300,
    holders: 80,
    volume1hUsd: 20_000,
    swaps1m: 30,
    bundlerPct: 12,
    top10Pct: 18,
    smartCount: 1,
    kolCount: 0,
    creatorStatus: "",
    ...over,
  };
}

export function snap(over: Partial<TokenSnapshot> = {}): TokenSnapshot {
  return {
    address: MINT,
    symbol: "GOOD",
    name: "Good Token",
    fetchedAtMs: NOW_SEC * 1000,
    priceUsd: 0.000014,
    mcUsd: 14_000,
    liquidityUsd: 9_000,
    holders: 90,
    createdTs: NOW_SEC - 300,
    launchpad: "pump",
    launchpadPlatform: "Pump.fun",
    launchpadStatus: 1,
    progressPct: 40,
    athPriceUsd: 0.0000155,
    vol5mUsd: 12_000,
    buyVol5mUsd: 8_000,
    sellVol5mUsd: 4_000,
    buys5m: 160,
    sells5m: 90,
    swaps5m: 250,
    vol1mUsd: 2_500,
    buyVol1mUsd: 1_600,
    sellVol1mUsd: 900,
    price5mAgoUsd: 0.000011,
    price1mAgoUsd: 0.0000135,
    renouncedMint: true,
    renouncedFreeze: true,
    buyTaxPct: 0,
    sellTaxPct: 0,
    washTrading: false,
    rugRatio: 0.1,
    bundlerPct: 12,
    insiderPct: 3,
    entrapmentPct: 2,
    botDegenPct: 10,
    top10PctGmgn: 20,
    creatorHoldPct: 0,
    creatorStatus: "",
    creatorAddress: "Dev111111111111111111111111111111111111111",
    creatorLaunches: 1,
    smartWallets: 1,
    kolWallets: 0,
    whaleWallets: 0,
    bundlerWallets: 4,
    sniperWallets: 2,
    ...over,
  };
}

export function holders(over: Partial<HolderStats> = {}): HolderStats {
  return {
    top10PctExPool: 18,
    sniperHoldPct: 3,
    bundlerHoldPct: 5,
    devHoldPct: 0,
    smartHoldingCount: 1,
    smartSellingCount: 0,
    largestFundingClusterPct: 0,
    sampleSize: 90,
    ...over,
  };
}

/** Steady climb with higher lows, ending near the snapshot price. */
export function candles(closes = [0.000008, 0.000010, 0.000011, 0.000012, 0.0000135]): Candle[] {
  return closes.map((c, i) => ({ t: NOW_SEC - 300 + i * 60, o: i ? closes[i - 1]! : c * 0.9, h: c * 1.05, l: (i ? closes[i - 1]! : c * 0.9) * 0.99, c, usd: 2000 }));
}

export function position(over: Partial<Position> = {}): Position {
  return {
    id: "p1",
    mint: MINT,
    symbol: "GOOD",
    mode: "paper",
    status: "open",
    openedAtMs: NOW_SEC * 1000,
    entryPriceUsd: 1,
    entryMcUsd: 14_000,
    costSol: 0.0502,
    initialTokens: 1000,
    tokens: 1000,
    peakPriceUsd: 1,
    tp1Done: false,
    tp2Done: false,
    realizedSol: 0,
    solUsdAtEntry: 1,
    lastPriceUsd: 1,
    lastPriceAtMs: NOW_SEC * 1000,
    protection: "local_only",
    entry: { smartWallets: 2, kolWallets: 1, whaleWallets: 0, bundlerWallets: 6, liquidityUsd: 9_000, creatorStatus: "", launchpadStatus: 1 },
    watch: {},
    ...over,
  };
}
