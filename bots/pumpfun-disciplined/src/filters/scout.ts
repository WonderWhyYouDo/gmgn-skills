import type { BotConfig } from "../config.js";
import type { TrenchToken } from "../gmgn/types.js";
import { brandHit, isStablecoinLookalike, RunnerRegistry } from "./names.js";

export interface Verdict {
  pass: boolean;
  /** Every failed rule, as stable machine-readable codes with the numbers that triggered them. */
  reasons: string[];
  /** Informational notes (unknown fields, soft signals). Never block on their own. */
  notes: string[];
  score: number;
}

export function isPumpfun(address: string, platform: string): boolean {
  const p = platform.toLowerCase().replace(/[^a-z]/g, "");
  return address.endsWith("pump") && (p === "pumpfun" || p === "pump");
}

/**
 * Scout (Section 3.3 + hard limits in 3.1): cheap checks on the trenches row only.
 * Fields that need `token info` (5-minute volume, holder growth) are checked again by Analyst.
 */
export function scout(t: TrenchToken, nowSec: number, cfg: BotConfig, runners?: RunnerRegistry): Verdict {
  const u = cfg.universe;
  const reasons: string[] = [];
  const notes: string[] = [];
  const age = nowSec - t.createdTs;

  if (u.only_pumpfun && !isPumpfun(t.address, t.platform)) reasons.push(`not_pumpfun(platform=${t.platform})`);
  if (t.createdTs <= 0) reasons.push("age_unknown");
  else if (age < u.token_age_min_seconds) reasons.push(`too_young(${age}s)`);
  else if (age > u.token_age_max_seconds) reasons.push(`too_old(${age}s)`);
  if (t.mcUsd < u.entry_mc_min_usd) reasons.push(`mc_below_floor(${Math.round(t.mcUsd)})`);
  if (t.mcUsd > u.entry_mc_max_usd) reasons.push(`mc_above_cap(${Math.round(t.mcUsd)})`);
  if (t.holders < u.min_holders) reasons.push(`holders_low(${t.holders})`);
  // A token at most 15 minutes old has 1h volume == lifetime volume; it must at least clear the 5m floor.
  if (t.volume1hUsd < u.min_5m_volume_usd) reasons.push(`volume_low(${Math.round(t.volume1hUsd)})`);
  if (u.skip_wash_trading && t.washTrading) reasons.push("wash_trading");
  if (t.bundlerPct !== undefined && t.bundlerPct > cfg.bundler.hard_cap) reasons.push(`bundler_over_cap(${t.bundlerPct.toFixed(1)})`);
  if (u.skip_if_dev_sold && t.creatorStatus === "sell") reasons.push("dev_sold");
  if (u.skip_stablecoin_lookalikes && isStablecoinLookalike(t.symbol, t.name)) reasons.push("stablecoin_lookalike");
  if (u.skip_brand_clones) {
    const b = brandHit(t.symbol, t.name, u.brand_blocklist);
    if (b) reasons.push(`brand_clone(${b})`);
  }
  if (u.skip_copycats_of_runners && runners) {
    const orig = runners.copycatOf(t.address, t.symbol, t.name, nowSec * 1000);
    if (orig) reasons.push(`copycat_of(${orig})`);
  }
  if (t.bundlerPct === undefined) notes.push("bundler_unknown_in_trenches");

  // Rank survivors: ideal MC band, real volume, smart money, holders. Purely for ordering.
  let score = 0;
  if (t.mcUsd >= u.entry_mc_ideal_min_usd && t.mcUsd <= u.entry_mc_ideal_max_usd) score += 2;
  score += Math.min(3, t.volume1hUsd / u.min_5m_volume_usd);
  score += Math.min(3, t.smartCount + t.kolCount);
  score += Math.min(2, t.holders / 100);
  score += Math.min(1, t.swaps1m / 50);

  return { pass: reasons.length === 0, reasons, notes, score };
}
