import { test } from "node:test";
import assert from "node:assert/strict";
import { currentStop, decideExits, detectRedFlags, gapBelowPct } from "../src/exits/engine.js";
import { buildConditionOrders, worstTrailExitMultiple } from "../src/exits/plan.js";
import type { BotConfig } from "../src/config.js";
import type { Position } from "../src/state/types.js";
import { cfg, NOW_SEC, position } from "./helpers.js";

/**
 * Drive the paper exit engine through a price path, filling every sell at the tick price.
 * Entry is 1.0 so prices read as multiples of entry. Returns SOL-equivalent proceeds per 1.0 invested.
 */
function simulate(prices: number[], c: BotConfig, start: Partial<Position> = {}, stepMs = 2000) {
  const pos = position(start);
  const log: { price: number; reason: string; fraction: number; tokens: number }[] = [];
  let proceeds = 0;
  let t = pos.openedAtMs;
  for (const price of prices) {
    t += stepMs;
    const d = decideExits(pos, { nowMs: t, priceUsd: price, redFlags: [] }, c, false);
    pos.peakPriceUsd = d.peakPriceUsd;
    pos.watch = d.watch;
    for (const a of d.actions) {
      const sold = pos.tokens * a.fraction;
      pos.tokens -= sold;
      proceeds += (sold / pos.initialTokens) * price;
      if (a.reason === "tp1") pos.tp1Done = true;
      if (a.reason === "tp2") pos.tp2Done = true;
      log.push({ price, reason: a.reason, fraction: a.fraction, tokens: pos.tokens });
    }
    if (pos.tokens <= 0) break;
  }
  return { pos, log, proceeds };
}

test("GIB path: +50% takes half, stop moves to breakeven, later dump keeps the locked gain", () => {
  const c = cfg((x) => (x.exits.tp2_enabled = false));
  // Ran to about 2x, then dumped 80%+, sampled every 2 seconds.
  const path = [1.1, 1.3, 1.52, 1.7, 1.9, 2.0, 1.85, 1.6, 1.38, 1.0, 0.6, 0.4];
  const { log, proceeds } = simulate(path, c);
  assert.equal(log[0]!.reason, "tp1");
  assert.equal(log[0]!.price, 1.52);
  assert.equal(log[0]!.fraction, 0.5);
  assert.equal(log[1]!.reason, "trail_stop"); // 2.0 peak * 0.7 = 1.4; fires at 1.38
  assert.ok(proceeds > 1.4, `whole trade must finish well in profit, got ${proceeds}`);
  // The old rule set (no TP before 2X, -30% stop that filled at -38.7%) lost 38.7% on this path.
  assert.ok(proceeds - 1 > 0.4);
});

test("GIB path with an instant gap from 2x to -80%: the TP1 half is still banked", () => {
  const c = cfg((x) => (x.exits.tp2_enabled = false));
  const { log, proceeds } = simulate([1.3, 1.55, 2.0, 0.2], c);
  assert.deepEqual(log.map((l) => l.reason), ["tp1", "trail_stop"]);
  // 0.5 * 1.55 + 0.5 * 0.2 = 0.875 -> -12.5% instead of -38.7%
  assert.ok(Math.abs(proceeds - 0.875) < 1e-9);
});

test("TP2 at 2x sells half of the remainder, trail handles the rest", () => {
  const { log, proceeds } = simulate([1.5, 2.0, 2.4, 1.6], cfg());
  assert.deepEqual(log.map((l) => l.reason), ["tp1", "tp2", "trail_stop"]);
  // 0.5*1.5 + 0.25*2.0 + 0.25*1.6 (2.4 peak * 0.7 = 1.68 stop, filled at the 1.6 tick)
  assert.ok(Math.abs(proceeds - 1.65) < 1e-9);
});

test("TP1 and TP2 fire on the same tick when price jumps straight past 2x", () => {
  const { log } = simulate([2.2], cfg());
  assert.deepEqual(log.map((l) => [l.reason, l.fraction]), [["tp1", 0.5], ["tp2", 0.5]]);
  assert.equal(log[1]!.tokens, 250);
});

test("hard stop before TP1 sells 100% at -30%", () => {
  const { log } = simulate([0.9, 0.8, 0.71, 0.69], cfg());
  assert.equal(log.length, 1);
  assert.equal(log[0]!.reason, "hard_stop");
  assert.equal(log[0]!.fraction, 1);
});

test("breakeven stop after TP1 when the trail is not active", () => {
  const c = cfg((x) => {
    x.exits.tp2_enabled = false;
    x.exits.trail_activation_pct = 80;
  });
  const { log } = simulate([1.5, 1.3, 1.01, 0.99], c);
  assert.deepEqual(log.map((l) => l.reason), ["tp1", "breakeven_stop"]);
  assert.equal(currentStop({ entryPriceUsd: 1, tp1Done: true }, 1.5, c).source, "breakeven_stop");
});

test("trail never sits below entry", () => {
  const c = cfg((x) => (x.exits.trail_drop_from_peak_pct = 50));
  const s = currentStop({ entryPriceUsd: 1, tp1Done: true }, 1.6, c);
  assert.equal(s.priceUsd, 1); // 1.6 * 0.5 = 0.8 -> floored at entry
});

test("time stop: TP1 not reached within N minutes exits everything", () => {
  const c = cfg();
  const pos = position();
  const before = decideExits(pos, { nowMs: pos.openedAtMs + 14.9 * 60_000, priceUsd: 1.2, redFlags: [] }, c, false);
  assert.equal(before.actions.length, 0);
  const after = decideExits(pos, { nowMs: pos.openedAtMs + 15 * 60_000, priceUsd: 1.2, redFlags: [] }, c, false);
  assert.equal(after.actions[0]!.reason, "time_stop");
  const afterTp1 = decideExits({ ...pos, tp1Done: true }, { nowMs: pos.openedAtMs + 30 * 60_000, priceUsd: 1.2, redFlags: [] }, c, false);
  assert.equal(afterTp1.actions.length, 0, "time stop only applies before TP1");
});

test("N is configurable", () => {
  const c = cfg((x) => (x.exits.time_stop_minutes = 5));
  const pos = position();
  const d = decideExits(pos, { nowMs: pos.openedAtMs + 5 * 60_000, priceUsd: 1.1, redFlags: [] }, c, false);
  assert.equal(d.actions[0]!.reason, "time_stop");
});

test("red flags sell 100% immediately, even in profit", () => {
  const pos = position();
  const d = decideExits(pos, { nowMs: pos.openedAtMs + 1000, priceUsd: 1.4, redFlags: ["dev_sold"] }, cfg(), false);
  assert.deepEqual(d.actions.map((a) => [a.reason, a.fraction]), [["red_flag:dev_sold", 1]]);
});

test("server-managed: no local TP/stop orders, but time stop, breakeven and red flags stay local", () => {
  const c = cfg();
  const pos = position();
  const t0 = pos.openedAtMs;
  assert.equal(decideExits(pos, { nowMs: t0 + 2000, priceUsd: 1.55, redFlags: [] }, c, true).actions.length, 0);
  assert.equal(decideExits(pos, { nowMs: t0 + 2000, priceUsd: 0.69, redFlags: [] }, c, true).actions.length, 0);
  assert.equal(decideExits(pos, { nowMs: t0 + 15 * 60_000, priceUsd: 1.1, redFlags: [] }, c, true).actions[0]!.reason, "time_stop");
  assert.equal(decideExits({ ...pos, tp1Done: true }, { nowMs: t0 + 2000, priceUsd: 0.99, redFlags: [] }, c, true).actions[0]!.reason, "breakeven_stop");
  assert.equal(decideExits(pos, { nowMs: t0 + 2000, priceUsd: 1.1, redFlags: ["dev_sold"] }, c, true).actions[0]!.reason, "red_flag:dev_sold");
});

test("server-managed watchdog sells only after the grace period", () => {
  const c = cfg();
  let pos = position();
  const t0 = pos.openedAtMs;
  // Price far below the -30% stop: 0.6 < 0.7 * 0.95
  let d = decideExits(pos, { nowMs: t0 + 1000, priceUsd: 0.6, redFlags: [] }, c, true);
  assert.equal(d.actions.length, 0);
  pos = { ...pos, watch: d.watch };
  d = decideExits(pos, { nowMs: t0 + 1000 + c.exits.watchdog_grace_seconds * 1000, priceUsd: 0.6, redFlags: [] }, c, true);
  assert.equal(d.actions[0]!.reason, "watchdog:hard_stop");
  // Recovering above the margin clears the timer
  const cleared = decideExits({ ...pos, watch: { stop: t0 } }, { nowMs: t0 + 60_000, priceUsd: 0.9, redFlags: [] }, c, true);
  assert.equal(cleared.watch.stop, undefined);
});

test("gapBelowPct measures how far a fill is below the planned stop", () => {
  assert.equal(gapBelowPct(0.57, 0.7).toFixed(1), "18.6"); // the Lion/ONYX case: planned -30%, filled -43%
  assert.equal(gapBelowPct(0.8, 0.7), 0);
});

test("red-flag detection", () => {
  const c = cfg();
  const entry = position().entry;
  const base = { creatorStatus: "", smartWallets: 2, kolWallets: 1, bundlerWallets: 6, liquidityUsd: 9000, launchpadStatus: 1 };
  assert.deepEqual(detectRedFlags(entry, base, c), []);
  assert.deepEqual(detectRedFlags(entry, { ...base, creatorStatus: "sell" }, c), ["dev_sold"]);
  assert.match(detectRedFlags(entry, { ...base, smartWallets: 0, kolWallets: 1 }, c)[0]!, /^smart_money_exit/);
  assert.match(detectRedFlags(entry, { ...base, bundlerWallets: 3 }, c)[0]!, /^bundlers_selling/);
  // Liquidity "drop" on the bonding curve is just price; only counts after migration.
  assert.deepEqual(detectRedFlags(entry, { ...base, liquidityUsd: 1000 }, c), []);
  const migrated = { ...entry, launchpadStatus: 2 };
  assert.match(detectRedFlags(migrated, { ...base, launchpadStatus: 2, liquidityUsd: 3000 }, c)[0]!, /^liquidity_pulled/);
});

test("server-side ladder matches the exit policy", () => {
  assert.deepEqual(buildConditionOrders(cfg()), [
    { order_type: "profit_stop", side: "sell", price_scale: "50", sell_ratio: "50" },
    { order_type: "profit_stop", side: "sell", price_scale: "100", sell_ratio: "50" },
    { order_type: "loss_stop", side: "sell", price_scale: "30", sell_ratio: "100" },
    { order_type: "profit_stop_trace", side: "sell", price_scale: "50", sell_ratio: "100", drawdown_rate: "30" },
  ]);
  assert.equal(buildConditionOrders(cfg((x) => (x.exits.tp2_enabled = false))).length, 3);
  assert.ok(Math.abs(worstTrailExitMultiple(cfg()) - 1.05) < 1e-9, "server trail can never exit below 1.05x entry");
});

test("engine ignores ticks without a price", () => {
  const pos = position();
  assert.equal(decideExits(pos, { nowMs: NOW_SEC * 1000, priceUsd: 0, redFlags: [] }, cfg(), false).actions.length, 0);
});
