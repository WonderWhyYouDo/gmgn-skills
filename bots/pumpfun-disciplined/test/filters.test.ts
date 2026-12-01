import { test } from "node:test";
import assert from "node:assert/strict";
import { analyst, bundlerTier } from "../src/filters/analyst.js";
import { entrySignal } from "../src/filters/entry.js";
import { brandHit, isStablecoinLookalike, RunnerRegistry } from "../src/filters/names.js";
import { scout } from "../src/filters/scout.js";
import type { Tick } from "../src/gmgn/types.js";
import { candles, cfg, holders, MINT, NOW_SEC, snap, trench } from "./helpers.js";

const run = (s = snap(), h = holders(), cs = candles(), prev?: number) => analyst({ snap: s, holders: h, candles: cs, prevHolders: prev, nowSec: NOW_SEC }, cfg());

test("a clean token passes Scout and Analyst", () => {
  const v = scout(trench(), NOW_SEC, cfg());
  assert.deepEqual(v.reasons, []);
  const a = run(snap(), holders(), candles(), 80);
  assert.deepEqual(a.reasons, []);
  assert.equal(a.bundlerTier, "ok");
});

test("GIB: $6.55K MC under the $8K floor with 40%+ bundler and no smart money is rejected", () => {
  const v = scout(trench({ mcUsd: 6550, bundlerPct: 42, smartCount: 0 }), NOW_SEC, cfg());
  assert.ok(v.reasons.some((r) => r.startsWith("mc_below_floor")));
  assert.ok(v.reasons.some((r) => r.startsWith("bundler_over_cap")));
  const a = run(snap({ mcUsd: 6550, bundlerPct: 42, smartWallets: 0 }));
  assert.ok(a.reasons.some((r) => r.startsWith("mc_below_floor")));
  assert.equal(a.bundlerTier, "reject");
});

test("kit: 34% bundler from a serial bundled deployer is rejected", () => {
  const a = run(snap({ bundlerPct: 34, creatorLaunches: 12, smartWallets: 0, kolWallets: 0 }));
  assert.ok(a.reasons.some((r) => r.startsWith("serial_bundled_deployer")));
  assert.ok(a.reasons.some((r) => r.includes("needs_smart_money")));
});

test("bundler final rule: <=25 ok, 25-30 momentum, 30-35 smart money, never above 35", () => {
  const c = cfg();
  const t = (b: number, over = {}, h = holders()) => bundlerTier({ snap: snap({ bundlerPct: b, ...over }), holders: h, candles: [], prevHolders: 80, nowSec: NOW_SEC }, c).tier;
  assert.equal(t(25), "ok");
  assert.equal(t(28), "momentum"); // buy vol 8000 vs sell 4000 = 2.0 >= 1.5, price up, holders up
  assert.equal(t(28, { buyVol5mUsd: 4000, sellVol5mUsd: 4000 }), "reject");
  assert.equal(t(33, { smartWallets: 2 }), "smart_money");
  assert.equal(t(33, { smartWallets: 0, kolWallets: 0, whaleWallets: 0 }), "reject");
  assert.equal(t(33, { smartWallets: 2 }, holders({ smartSellingCount: 1 })), "reject", "smart money already dumping");
  assert.equal(t(35.1, { smartWallets: 5 }), "reject");
  assert.equal(bundlerTier({ snap: snap({ bundlerPct: undefined }), holders: holders(), candles: [], nowSec: NOW_SEC }, c).tier, "reject", "unknown bundler fails closed");
});

test("40%+ bundler with 20%+ snipers (dump pattern) is rejected", () => {
  const a = run(snap({ bundlerPct: 41 }), holders({ sniperHoldPct: 22 }));
  assert.ok(a.reasons.some((r) => r.includes("over_hard_cap")));
  assert.ok(a.reasons.some((r) => r.startsWith("snipers")));
});

test("fake volume: 0% bundler, 4 holders, big volume is rejected", () => {
  const v = scout(trench({ bundlerPct: 0, holders: 4, volume1hUsd: 60_000 }), NOW_SEC, cfg());
  assert.ok(v.reasons.some((r) => r.startsWith("holders_low")));
  const a = run(snap({ bundlerPct: 0, holders: 4, vol5mUsd: 40_000, buyVol5mUsd: 30_000, sellVol5mUsd: 10_000 }));
  assert.ok(a.reasons.includes("fake_volume_few_holders"));
  assert.ok(a.reasons.some((r) => r.startsWith("volume_vs_holders")));
});

test("volume bot: tiny repeated ~$1 trades are rejected", () => {
  const a = run(snap({ vol5mUsd: 6_000, swaps5m: 5_000 }));
  assert.ok(a.reasons.some((r) => r.startsWith("tiny_trades")));
});

test("clone floods: Jensen / Huang / Nvidia are brand clones", () => {
  for (const name of ["Jensen", "HUANG", "Nvidia AI", "NVlDIA"]) {
    assert.ok(brandHit(name, name, cfg().universe.brand_blocklist), name);
    const v = scout(trench({ symbol: name, name }), NOW_SEC, cfg());
    assert.ok(v.reasons.some((r) => r.startsWith("brand_clone")), name);
  }
});

test("copycats of a token that already ran are skipped", () => {
  const reg = new RunnerRegistry();
  reg.add("Orig1111111111111111111111111111111111pump", "VOUCH", "Vouch", NOW_SEC * 1000);
  const v = scout(trench({ symbol: "vouch", name: "VOUCH 2.0" }), NOW_SEC, cfg(), reg);
  assert.ok(v.reasons.some((r) => r.startsWith("copycat_of")));
  // the runner itself is not its own copycat
  assert.equal(reg.copycatOf("Orig1111111111111111111111111111111111pump", "VOUCH", "Vouch", NOW_SEC * 1000), undefined);
});

test("stablecoin lookalikes are skipped", () => {
  assert.ok(isStablecoinLookalike("USDC", "USD Coin"));
  assert.ok(isStablecoinLookalike("USD1", "World Liberty USD"));
  assert.ok(!isStablecoinLookalike("PEPE", "Pepe"));
});

test("only pump.fun: address must end in 'pump' and launchpad must be Pump.fun", () => {
  assert.ok(scout(trench({ address: MINT.replace(/pump$/, "bonk") }), NOW_SEC, cfg()).reasons.some((r) => r.startsWith("not_pumpfun")));
  assert.ok(scout(trench({ platform: "letsbonk" }), NOW_SEC, cfg()).reasons.some((r) => r.startsWith("not_pumpfun")));
});

test("age window uses real launch age: 1-15 minutes", () => {
  assert.ok(scout(trench({ createdTs: NOW_SEC - 30 }), NOW_SEC, cfg()).reasons.some((r) => r.startsWith("too_young")));
  assert.ok(scout(trench({ createdTs: NOW_SEC - 1000 }), NOW_SEC, cfg()).reasons.some((r) => r.startsWith("too_old")));
});

test("never enter above $25K", () => {
  assert.ok(scout(trench({ mcUsd: 26_000 }), NOW_SEC, cfg()).reasons.some((r) => r.startsWith("mc_above_cap")));
});

test("spike-and-dump (STF-style) is rejected, stricter under 3 minutes", () => {
  const cs = candles([0.00001, 0.000025, 0.000013]);
  const a = run(snap({ priceUsd: 0.000013, athPriceUsd: 0.000026 }), holders(), cs);
  assert.ok(a.reasons.some((r) => r.startsWith("spike_and_dump")));
  // 25% off a 1.8x spike: passes the normal rule, fails the under-3-minute rule
  const cs2 = candles([0.00001, 0.000018, 0.0000135]);
  const older = analyst({ snap: snap({ priceUsd: 0.0000135, athPriceUsd: 0.0000185 }), holders: holders(), candles: cs2, nowSec: NOW_SEC }, cfg());
  assert.ok(!older.reasons.some((r) => r.startsWith("spike_and_dump")));
  const young = analyst({ snap: snap({ priceUsd: 0.0000135, athPriceUsd: 0.0000185, createdTs: NOW_SEC - 120 }), holders: holders(), candles: cs2, nowSec: NOW_SEC }, cfg());
  assert.ok(young.reasons.some((r) => r.startsWith("spike_and_dump")));
});

test("parabolic top and down-50%-from-high are rejected", () => {
  const para = candles([0.000008, 0.000009, 0.00001, 0.000014]);
  para[para.length - 1]!.o = 0.0000095;
  const a = run(snap(), holders(), para);
  assert.ok(a.reasons.some((r) => r.startsWith("parabolic_top")));
  const b = run(snap({ priceUsd: 0.000007, athPriceUsd: 0.000015 }));
  assert.ok(b.reasons.some((r) => r.startsWith("down_50pct_from_high")));
});

test("dev sold, mint/freeze not renounced, phishing, top-10 and sells-outpacing are each rejected", () => {
  assert.ok(run(snap({ creatorStatus: "sell" })).reasons.includes("dev_sold"));
  assert.ok(run(snap({ renouncedMint: false })).reasons.some((r) => r.startsWith("mint_not_renounced")));
  assert.ok(run(snap({ renouncedFreeze: undefined })).reasons.some((r) => r.startsWith("freeze_not_renounced")));
  assert.ok(run(snap({ entrapmentPct: 12 })).reasons.some((r) => r.startsWith("phishing")));
  assert.ok(run(snap(), holders({ top10PctExPool: 31 })).reasons.some((r) => r.startsWith("top10")));
  assert.ok(run(snap({ buys5m: 50, sells5m: 80 })).reasons.some((r) => r.startsWith("sells_outpace_buys")));
  assert.ok(run(snap({ holders: 70 }), holders(), candles(), 80).reasons.some((r) => r.startsWith("holders_shrinking")));
});

test("liquidity floor applies after migration, not on the bonding curve", () => {
  assert.ok(!run(snap({ liquidityUsd: 2000, launchpadStatus: 1 })).reasons.some((r) => r.startsWith("liquidity_low")));
  assert.ok(run(snap({ liquidityUsd: 2000, launchpadStatus: 2 })).reasons.some((r) => r.startsWith("liquidity_low")));
});

const ticks = (prices: number[], endMs: number, stepMs = 1500): Tick[] => prices.map((p, i) => ({ tMs: endMs - (prices.length - 1 - i) * stepMs, price: p }));

test("entry: buys a pullback that holds support", () => {
  const now = 1_000_000;
  // run up to 1.20, dip to ~1.06, then hold above 1.06 for the last 5+ seconds
  const s = entrySignal(ticks([1.0, 1.1, 1.2, 1.12, 1.06, 1.07, 1.065, 1.07, 1.068], now), now, cfg(), true);
  assert.equal(s.go, true, s.reason);
});

test("entry: never buys a run of green ticks", () => {
  const now = 1_000_000;
  const s = entrySignal(ticks([1.0, 1.2, 1.1, 1.0, 1.02, 1.04, 1.06, 1.08], now), now, cfg(), true);
  assert.equal(s.go, false);
  assert.match(s.reason, /^green_run/);
});

test("entry: rejects no pullback, too-deep pullback, broken support, weak buys", () => {
  const now = 1_000_000;
  const c = cfg();
  assert.match(entrySignal(ticks([1.0, 1.05, 1.1, 1.09, 1.1, 1.095], now), now, c, true).reason, /^no_pullback/);
  assert.match(entrySignal(ticks([1.0, 1.5, 1.2, 1.0, 1.0, 0.99, 1.0], now), now, c, true).reason, /^pullback_too_deep/);
  assert.equal(entrySignal(ticks([1.0, 1.2, 1.1, 1.08, 1.12, 1.03, 1.02], now), now, c, true).reason, "support_broken");
  assert.equal(entrySignal(ticks([1.0, 1.1, 1.2, 1.12, 1.06, 1.07, 1.065, 1.07, 1.068], now), now, c, false).reason, "buys_not_strong");
});
