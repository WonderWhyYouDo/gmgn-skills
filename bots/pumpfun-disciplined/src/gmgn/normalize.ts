import { bool, num, opt, str } from "../util/num.js";
import type { Candle, HolderStats, TokenSnapshot, TrenchToken } from "./types.js";

type Obj = Record<string, unknown>;
const o = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});

/** GMGN ratios are documented as 0-1. Convert to 0-100; tolerate values already in percent. */
export function ratePct(v: unknown): number | undefined {
  const n = opt(v);
  if (n === undefined) return undefined;
  return n <= 1 ? n * 100 : n;
}

export function normalizeCreatorStatus(v: unknown): string {
  const s = str(v).toLowerCase();
  if (s.includes("sell") || s.includes("close")) return "sell";
  if (s.includes("hold")) return "hold";
  return "";
}

export function normalizeTrenches(data: unknown): TrenchToken[] {
  const out: TrenchToken[] = [];
  const d = o(data);
  for (const stage of ["new_creation", "near_completion", "completed"] as const) {
    const list = d[stage];
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const t = o(raw);
      const address = str(t.address);
      if (!address) continue;
      out.push({
        address,
        symbol: str(t.symbol),
        name: str(t.name),
        platform: str(t.launchpad_platform),
        exchange: str(t.exchange),
        stage,
        mcUsd: num(t.usd_market_cap, 0),
        liquidityUsd: num(t.liquidity, 0),
        createdTs: num(t.created_timestamp, 0),
        holders: num(t.holder_count, 0),
        volume1hUsd: num(t.volume_1h, 0),
        swaps1m: num(t.swaps_1m, 0),
        bundlerPct: ratePct(t.bundler_trader_amount_rate),
        top10Pct: ratePct(t.top_10_holder_rate),
        rugRatio: opt(t.rug_ratio),
        sniperCount: opt(t.sniper_count),
        smartCount: num(t.smart_degen_count, 0),
        kolCount: num(t.renowned_count, 0),
        creatorStatus: normalizeCreatorStatus(t.creator_token_status),
        creatorBalancePct: ratePct(t.creator_balance_rate),
        washTrading: bool(t.is_wash_trading),
        renouncedMint: bool(t.renounced_mint),
        renouncedFreeze: bool(t.renounced_freeze_account),
      });
    }
  }
  return out;
}

/** Merge `token info` and `token security` into one snapshot. */
export function normalizeSnapshot(infoRaw: unknown, securityRaw: unknown, nowMs: number): TokenSnapshot {
  const info = o(infoRaw);
  const sec = o(securityRaw);
  const price = o(info.price);
  const dev = o(info.dev);
  const stat = o(info.stat);
  const tags = o(info.wallet_tags_stat);
  const priceUsd = num(price.price, 0);
  const supply = num(info.circulating_supply, num(info.total_supply, 0));
  const progress = opt(info.launchpad_progress);
  const creatorStatus = normalizeCreatorStatus(sec.creator_token_status) || normalizeCreatorStatus(dev.creator_token_status);
  return {
    address: str(info.address),
    symbol: str(info.symbol),
    name: str(info.name),
    fetchedAtMs: nowMs,
    priceUsd,
    mcUsd: priceUsd * supply,
    liquidityUsd: num(info.liquidity, 0),
    holders: num(info.holder_count, num(stat.holder_count, 0)),
    createdTs: num(info.creation_timestamp, 0),
    launchpad: str(info.launchpad),
    launchpadPlatform: str(info.launchpad_platform),
    launchpadStatus: opt(info.launchpad_status),
    progressPct: progress === undefined ? undefined : progress <= 1 ? progress * 100 : progress,
    athPriceUsd: opt(info.ath_price),
    vol5mUsd: num(price.volume_5m, 0),
    buyVol5mUsd: num(price.buy_volume_5m, 0),
    sellVol5mUsd: num(price.sell_volume_5m, 0),
    buys5m: num(price.buys_5m, 0),
    sells5m: num(price.sells_5m, 0),
    swaps5m: num(price.swaps_5m, 0),
    vol1mUsd: num(price.volume_1m, 0),
    buyVol1mUsd: num(price.buy_volume_1m, 0),
    sellVol1mUsd: num(price.sell_volume_1m, 0),
    price5mAgoUsd: opt(price.price_5m),
    price1mAgoUsd: opt(price.price_1m),
    renouncedMint: bool(sec.renounced_mint),
    renouncedFreeze: bool(sec.renounced_freeze_account),
    buyTaxPct: ratePct(sec.buy_tax),
    sellTaxPct: ratePct(sec.sell_tax),
    washTrading: bool(sec.is_wash_trading),
    rugRatio: opt(sec.rug_ratio),
    bundlerPct: ratePct(sec.bundler_trader_amount_rate) ?? ratePct(stat.top_bundler_trader_percentage),
    insiderPct: ratePct(sec.rat_trader_amount_rate) ?? ratePct(stat.top_rat_trader_percentage),
    entrapmentPct: ratePct(stat.top_entrapment_trader_percentage),
    botDegenPct: ratePct(stat.bot_degen_rate),
    top10PctGmgn: ratePct(sec.top_10_holder_rate) ?? ratePct(stat.top_10_holder_rate),
    creatorHoldPct: ratePct(sec.creator_balance_rate) ?? ratePct(stat.creator_hold_rate),
    creatorStatus,
    creatorAddress: str(dev.creator_address),
    creatorLaunches: opt(dev.creator_open_count),
    smartWallets: num(tags.smart_wallets, 0),
    kolWallets: num(tags.renowned_wallets, 0),
    whaleWallets: num(tags.whale_wallets, 0),
    bundlerWallets: num(tags.bundler_wallets, 0),
    sniperWallets: num(tags.sniper_wallets, 0),
  };
}

const hasTag = (row: Obj, tag: string) => {
  const a = Array.isArray(row.maker_token_tags) ? row.maker_token_tags : [];
  const b = Array.isArray(row.tags) ? row.tags : [];
  return [...a, ...b].some((t) => str(t).toLowerCase() === tag);
};

/** Holder structure from `token holders --limit 100`. Pools and the bonding curve are excluded. */
export function holderStats(data: unknown, creatorAddress: string): HolderStats {
  const list = Array.isArray(o(data).list) ? (o(data).list as unknown[]) : [];
  const wallets = list.map(o).filter((r) => num(r.addr_type, 0) !== 2 && !str(r.exchange));
  const share = (r: Obj) => ratePct(r.amount_percentage) ?? 0;
  const top10 = [...wallets].sort((a, b) => share(b) - share(a)).slice(0, 10);
  const clusters = new Map<string, number>();
  const clusterSize = new Map<string, number>();
  for (const r of wallets) {
    const src = str(o(r.native_transfer).address);
    if (!src) continue;
    clusters.set(src, (clusters.get(src) ?? 0) + share(r));
    clusterSize.set(src, (clusterSize.get(src) ?? 0) + 1);
  }
  let largestCluster = 0;
  for (const [src, pct] of clusters) if ((clusterSize.get(src) ?? 0) >= 2) largestCluster = Math.max(largestCluster, pct);
  const smart = wallets.filter((r) => hasTag(r, "smart_degen") || hasTag(r, "kol") || hasTag(r, "renowned"));
  return {
    top10PctExPool: top10.reduce((s, r) => s + share(r), 0),
    sniperHoldPct: wallets.filter((r) => hasTag(r, "sniper")).reduce((s, r) => s + share(r), 0),
    bundlerHoldPct: wallets.filter((r) => hasTag(r, "bundler")).reduce((s, r) => s + share(r), 0),
    devHoldPct: wallets.filter((r) => hasTag(r, "dev") || (creatorAddress && str(r.address) === creatorAddress)).reduce((s, r) => s + share(r), 0),
    smartHoldingCount: smart.filter((r) => num(r.sell_amount_percentage, 0) < 0.5).length,
    smartSellingCount: smart.filter((r) => num(r.sell_amount_percentage, 0) >= 0.5).length,
    largestFundingClusterPct: largestCluster,
    sampleSize: wallets.length,
  };
}

export function normalizeKline(data: unknown): Candle[] {
  const list = Array.isArray(o(data).list) ? (o(data).list as unknown[]) : Array.isArray(data) ? (data as unknown[]) : [];
  return list
    .map(o)
    .map((r) => ({ t: num(r.time, 0), o: num(r.open, 0), h: num(r.high, 0), l: num(r.low, 0), c: num(r.close, 0), usd: num(r.amount, 0) }))
    .filter((c) => c.t > 0 && c.c > 0)
    .sort((a, b) => a.t - b.t);
}
