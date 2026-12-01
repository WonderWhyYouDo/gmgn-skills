import type { BotConfig } from "../config.js";
import type { Candle, HolderStats, TokenSnapshot } from "../gmgn/types.js";
import { brandHit, isStablecoinLookalike } from "./names.js";
import { isPumpfun, type Verdict } from "./scout.js";

export type BundlerTier = "ok" | "momentum" | "smart_money" | "reject";

export interface AnalystVerdict extends Verdict {
  bundlerTier: BundlerTier;
}

export interface AnalystInput {
  snap: TokenSnapshot;
  holders: HolderStats;
  /** 1-minute candles since launch, oldest first */
  candles: Candle[];
  /** holder count seen earlier (Scout), to require growth */
  prevHolders?: number;
  nowSec: number;
}

export function bundlerTier(input: AnalystInput, cfg: BotConfig): { tier: BundlerTier; why: string } {
  const b = input.snap.bundlerPct;
  const bc = cfg.bundler;
  if (b === undefined) return { tier: "reject", why: "bundler_unknown" };
  const tag = `bundler(${b.toFixed(1)})`;
  if (b > bc.hard_cap) return { tier: "reject", why: `${tag}_over_hard_cap` };
  if (b <= bc.max_ok) return { tier: "ok", why: tag };
  const s = input.snap;
  if (b <= bc.max_with_momentum) {
    const volRatio = s.sellVol5mUsd > 0 ? s.buyVol5mUsd / s.sellVol5mUsd : s.buyVol5mUsd > 0 ? Infinity : 0;
    const priceUp = s.price5mAgoUsd === undefined || s.priceUsd >= s.price5mAgoUsd;
    const holdersUp = input.prevHolders === undefined || s.holders >= input.prevHolders;
    if (volRatio >= bc.momentum_min_buy_sell_volume_ratio && priceUp && holdersUp) return { tier: "momentum", why: tag };
    return { tier: "reject", why: `${tag}_needs_momentum(vol_ratio=${volRatio.toFixed(2)},price_up=${priceUp},holders_up=${holdersUp})` };
  }
  // 30-35%: only with smart money / KOL / whales clearly holding, and none of them dumping.
  const smart = s.smartWallets + s.kolWallets + s.whaleWallets;
  if (smart >= bc.smart_money_min_wallets && input.holders.smartSellingCount === 0) return { tier: "smart_money", why: tag };
  return { tier: "reject", why: `${tag}_needs_smart_money(smart=${smart},smart_selling=${input.holders.smartSellingCount})` };
}

/** Analyst (Section 3.4). Pure: same input, same verdict. Every failure is listed. */
export function analyst(input: AnalystInput, cfg: BotConfig): AnalystVerdict {
  const u = cfg.universe;
  const { snap: s, holders: h, candles } = input;
  const reasons: string[] = [];
  const notes: string[] = [];
  const age = input.nowSec - s.createdTs;
  const strict = age < u.extra_strict_under_age_seconds;

  // Hard limits, re-checked on fresh data
  if (u.only_pumpfun && !isPumpfun(s.address, s.launchpadPlatform || s.launchpad)) reasons.push(`not_pumpfun(${s.launchpadPlatform || s.launchpad})`);
  if (s.mcUsd < u.entry_mc_min_usd) reasons.push(`mc_below_floor(${Math.round(s.mcUsd)})`);
  if (s.mcUsd > u.entry_mc_max_usd) reasons.push(`mc_above_cap(${Math.round(s.mcUsd)})`);
  if (age < u.token_age_min_seconds || age > u.token_age_max_seconds) reasons.push(`age_out_of_window(${age}s)`);
  if (u.skip_brand_clones && brandHit(s.symbol, s.name, u.brand_blocklist)) reasons.push("brand_clone");
  if (u.skip_stablecoin_lookalikes && isStablecoinLookalike(s.symbol, s.name)) reasons.push("stablecoin_lookalike");

  // Contract
  if (u.mint_renounced && s.renouncedMint !== true) reasons.push(`mint_not_renounced(${s.renouncedMint})`);
  if (u.freeze_renounced && s.renouncedFreeze !== true) reasons.push(`freeze_not_renounced(${s.renouncedFreeze})`);
  if (s.entrapmentPct === undefined) notes.push("phishing_unknown");
  else if (s.entrapmentPct >= u.phishing_pct_max) reasons.push(`phishing(${s.entrapmentPct.toFixed(1)})`);
  if (u.insider_pct_max != null && s.insiderPct !== undefined && s.insiderPct > u.insider_pct_max) reasons.push(`insiders(${s.insiderPct.toFixed(1)})`);
  const tax = Math.max(s.buyTaxPct ?? 0, s.sellTaxPct ?? 0);
  if (tax > u.max_tax_pct) reasons.push(`tax(${tax.toFixed(1)})`);

  // Dev
  if (u.skip_if_dev_sold && s.creatorStatus === "sell") reasons.push("dev_sold");
  const devHold = Math.max(s.creatorHoldPct ?? 0, h.devHoldPct);
  if (devHold > u.dev_hold_pct_max + 0.01) reasons.push(`dev_holds(${devHold.toFixed(2)})`);
  const serial = (s.creatorLaunches ?? 0) >= u.serial_deployer_min_launches;
  if (u.skip_serial_bundled_deployers && serial && (s.bundlerPct ?? 0) >= u.serial_deployer_bundler_pct) {
    reasons.push(`serial_bundled_deployer(launches=${s.creatorLaunches},bundler=${(s.bundlerPct ?? 0).toFixed(1)})`);
  }
  if (h.largestFundingClusterPct >= 15) notes.push(`shared_funding_cluster(${h.largestFundingClusterPct.toFixed(1)})`);

  // Holders
  if (h.sampleSize === 0) reasons.push("holders_unavailable");
  if (h.top10PctExPool >= u.top10_holder_pct_max) reasons.push(`top10(${h.top10PctExPool.toFixed(1)})`);
  if (h.sniperHoldPct >= u.sniper_pct_max) reasons.push(`snipers(${h.sniperHoldPct.toFixed(1)})`);
  if (s.holders < u.min_holders) reasons.push(`holders_low(${s.holders})`);
  if (input.prevHolders !== undefined && s.holders < input.prevHolders) reasons.push(`holders_shrinking(${input.prevHolders}->${s.holders})`);

  // Bundler tiers (final rule)
  const bt = bundlerTier(input, cfg);
  if (bt.tier === "reject") reasons.push(bt.why);

  // Volume quality
  if (s.vol5mUsd < u.min_5m_volume_usd) reasons.push(`vol5m_low(${Math.round(s.vol5mUsd)})`);
  if (u.skip_wash_trading && s.washTrading) reasons.push("wash_trading");
  if (s.botDegenPct !== undefined && s.botDegenPct >= u.bot_degen_pct_max) reasons.push(`bot_degen(${s.botDegenPct.toFixed(1)})`);
  if (s.holders > 0 && s.vol5mUsd / s.holders > u.max_volume_per_holder_usd) reasons.push(`volume_vs_holders(${Math.round(s.vol5mUsd / s.holders)}/holder)`);
  if (s.swaps5m > 0 && s.vol5mUsd / s.swaps5m < u.min_avg_trade_usd) reasons.push(`tiny_trades(avg=${(s.vol5mUsd / s.swaps5m).toFixed(2)})`);
  if ((s.bundlerPct ?? 0) < 1 && s.holders < 10 && s.vol5mUsd >= u.min_5m_volume_usd) reasons.push("fake_volume_few_holders");

  // Flow: buys must outpace sells over 5 minutes
  const countRatio = s.sells5m > 0 ? s.buys5m / s.sells5m : s.buys5m > 0 ? Infinity : 0;
  if (countRatio < u.min_buy_sell_ratio_5m || s.buyVol5mUsd < s.sellVol5mUsd) reasons.push(`sells_outpace_buys(count_ratio=${countRatio.toFixed(2)})`);

  // Liquidity: on the bonding curve the curve is the liquidity and cannot be pulled
  if (s.launchpadStatus === 2 && s.liquidityUsd < u.min_liquidity_usd) reasons.push(`liquidity_low(${Math.round(s.liquidityUsd)})`);

  // Price action
  for (const r of priceActionReasons(input, cfg, strict)) reasons.push(r);
  if (candles.length < 2) notes.push("few_candles");

  const score = (s.smartWallets + s.kolWallets) * 2 + Math.min(3, s.vol5mUsd / u.min_5m_volume_usd) + (bt.tier === "ok" ? 2 : 0);
  return { pass: reasons.length === 0, reasons, notes, score, bundlerTier: bt.tier };
}

export function priceActionReasons(input: AnalystInput, cfg: BotConfig, strict: boolean): string[] {
  const u = cfg.universe;
  const { snap: s, candles } = input;
  const out: string[] = [];
  const price = s.priceUsd;
  if (!(price > 0)) return ["no_price"];
  const high = Math.max(s.athPriceUsd ?? 0, ...candles.map((c) => c.h));
  const firstOpen = candles[0]?.o ?? 0;

  if (u.skip_down_50pct_from_high && high > 0 && price <= 0.5 * high) out.push(`down_50pct_from_high(${((1 - price / high) * 100).toFixed(0)}%)`);

  if (u.skip_spike_and_dump && firstOpen > 0 && high > 0) {
    const dumpPct = strict ? u.spike_dump_pct / 2 : u.spike_dump_pct;
    const multiple = strict ? Math.max(1.2, u.spike_multiple * 0.75) : u.spike_multiple;
    if (high >= multiple * firstOpen && price <= (1 - dumpPct / 100) * high) out.push(`spike_and_dump(high=${(high / firstOpen).toFixed(2)}x,off_high=${((1 - price / high) * 100).toFixed(0)}%)`);
  }

  const last = candles[candles.length - 1];
  if (u.skip_parabolic_top && last && last.o > 0) {
    const up = (last.c / last.o - 1) * 100;
    if (up >= u.parabolic_last_minute_pct && last.c >= 0.9 * last.h) out.push(`parabolic_top(last_1m=+${up.toFixed(0)}%)`);
  }

  if (u.require_higher_lows && candles.length >= 3) {
    const lows = candles.slice(-3).map((c) => c.l);
    const ok = lows[1]! >= lows[0]! * 0.98 && lows[2]! >= lows[1]! * 0.98;
    if (!ok) out.push("no_higher_lows");
  }

  if (u.skip_near_full_curve_no_pullback && (s.progressPct ?? 0) >= u.near_full_curve_pct) {
    const recentHigh = Math.max(...candles.slice(-3).map((c) => c.h), price);
    if (price >= 0.97 * recentHigh) out.push(`near_full_curve_no_pullback(progress=${(s.progressPct ?? 0).toFixed(0)})`);
  }
  return out;
}
