import type { BotConfig } from "../config.js";
import type { Tick } from "../gmgn/types.js";

export interface EntrySignal {
  go: boolean;
  reason: string;
  pullbackPct?: number;
}

/**
 * Pullback entry (Section 3.5): buy a dip that holds support, never a run of green ticks.
 * Works on a locally built tick series (price polls), so it does not need GMGN's Pro-only 1s candles.
 *
 * go = true only when ALL hold:
 *   - price is pullback_min..pullback_max % below the high of the lookback window
 *   - no new low during the last support_hold_seconds (support held)
 *   - the last ticks are not a run of more than max_green_ticks_in_row rises
 *   - buy volume over the last minute is at least sell volume (passed in)
 */
export function entrySignal(ticks: Tick[], nowMs: number, cfg: BotConfig, buysStrong: boolean): EntrySignal {
  const e = cfg.entry;
  const win = ticks.filter((t) => t.tMs >= nowMs - e.pullback_lookback_seconds * 1000 && t.tMs <= nowMs);
  if (win.length < 4) return { go: false, reason: "warming_up" };

  let hiIdx = 0;
  for (let i = 1; i < win.length; i++) if (win[i]!.price >= win[hiIdx]!.price) hiIdx = i;
  const high = win[hiIdx]!.price;
  const last = win[win.length - 1]!.price;
  const pullbackPct = (1 - last / high) * 100;

  let greens = 0;
  for (let i = win.length - 1; i > 0 && win[i]!.price > win[i - 1]!.price; i--) greens++;
  if (greens > e.max_green_ticks_in_row) return { go: false, reason: `green_run(${greens})`, pullbackPct };

  if (pullbackPct < e.pullback_min_pct) return { go: false, reason: `no_pullback(${pullbackPct.toFixed(1)}%)`, pullbackPct };
  if (pullbackPct > e.pullback_max_pct) return { go: false, reason: `pullback_too_deep(${pullbackPct.toFixed(1)}%)`, pullbackPct };

  const holdStart = nowMs - e.support_hold_seconds * 1000;
  const afterHigh = win.slice(hiIdx + 1);
  const beforeHold = afterHigh.filter((t) => t.tMs < holdStart);
  const inHold = afterHigh.filter((t) => t.tMs >= holdStart);
  if (beforeHold.length === 0 || inHold.length < 2) return { go: false, reason: "dip_still_forming", pullbackPct };
  const supportLow = Math.min(...beforeHold.map((t) => t.price));
  const holdLow = Math.min(...inHold.map((t) => t.price));
  if (holdLow < supportLow * 0.995) return { go: false, reason: "support_broken", pullbackPct };

  if (!buysStrong) return { go: false, reason: "buys_not_strong", pullbackPct };
  return { go: true, reason: `pullback(${pullbackPct.toFixed(1)}%)_support_held`, pullbackPct };
}
