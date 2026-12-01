/** Normalized shapes the rest of the bot works with. All percentages are 0-100. */

export interface TrenchToken {
  address: string;
  symbol: string;
  name: string;
  platform: string;
  exchange: string;
  stage: "new_creation" | "near_completion" | "completed";
  mcUsd: number;
  liquidityUsd: number;
  createdTs: number; // unix seconds
  holders: number;
  volume1hUsd: number;
  swaps1m: number;
  bundlerPct?: number;
  top10Pct?: number;
  rugRatio?: number;
  sniperCount?: number;
  smartCount: number;
  kolCount: number;
  creatorStatus: string;
  creatorBalancePct?: number;
  washTrading?: boolean;
  renouncedMint?: boolean;
  renouncedFreeze?: boolean;
}

export interface TokenSnapshot {
  address: string;
  symbol: string;
  name: string;
  fetchedAtMs: number;
  priceUsd: number;
  mcUsd: number;
  liquidityUsd: number;
  holders: number;
  createdTs: number;
  launchpad: string;
  launchpadPlatform: string;
  /** 0 = not opened, 1 = live on bonding curve, 2 = migrated */
  launchpadStatus?: number;
  /** bonding-curve progress, 0-100 */
  progressPct?: number;
  athPriceUsd?: number;
  vol5mUsd: number;
  buyVol5mUsd: number;
  sellVol5mUsd: number;
  buys5m: number;
  sells5m: number;
  swaps5m: number;
  vol1mUsd: number;
  buyVol1mUsd: number;
  sellVol1mUsd: number;
  price5mAgoUsd?: number;
  price1mAgoUsd?: number;
  renouncedMint?: boolean;
  renouncedFreeze?: boolean;
  buyTaxPct?: number;
  sellTaxPct?: number;
  washTrading?: boolean;
  rugRatio?: number;
  bundlerPct?: number;
  insiderPct?: number;
  entrapmentPct?: number;
  botDegenPct?: number;
  top10PctGmgn?: number;
  creatorHoldPct?: number;
  /** "hold" | "sell" | "" — normalized from GMGN's hold/sell/creator_hold/creator_close */
  creatorStatus: string;
  creatorAddress: string;
  creatorLaunches?: number;
  smartWallets: number;
  kolWallets: number;
  whaleWallets: number;
  bundlerWallets: number;
  sniperWallets: number;
}

export interface HolderStats {
  /** Top-10 share excluding pools / bonding curve, 0-100 */
  top10PctExPool: number;
  sniperHoldPct: number;
  bundlerHoldPct: number;
  devHoldPct: number;
  smartHoldingCount: number;
  /** Smart/KOL holders that already sold more than half of what they bought */
  smartSellingCount: number;
  /** Largest share of supply held by wallets that share one funding source, 0-100 */
  largestFundingClusterPct: number;
  sampleSize: number;
}

export interface Candle {
  t: number; // unix seconds
  o: number;
  h: number;
  l: number;
  c: number;
  usd: number;
}

export interface Tick {
  tMs: number;
  price: number;
}
