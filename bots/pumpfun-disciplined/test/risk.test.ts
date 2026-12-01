import { test } from "node:test";
import assert from "node:assert/strict";
import { liveLocks, readSecrets, validateConfig } from "../src/config.js";
import { entryBlockers, freshLedger, recordClose, rollLedger, withinTradingHours } from "../src/risk/risk.js";
import { redact } from "../src/state/store.js";
import { dayKey } from "../src/util/num.js";
import { cfg } from "./helpers.js";

const ctx = (over = {}) => ({ nowMs: Date.UTC(2026, 11, 1, 18), balanceSol: 0.5, hasOpenPosition: false, nonBotHoldings: [], killSwitchExternal: false, ...over });

test("allowed when nothing blocks", () => {
  assert.deepEqual(entryBlockers(freshLedger("2026-12-01"), ctx(), cfg()), []);
});

test("one position at a time", () => {
  assert.ok(entryBlockers(freshLedger("d"), ctx({ hasOpenPosition: true }), cfg()).includes("position_open"));
});

test("fee reserve: needs buy size + tx fees + 0.02 SOL", () => {
  const c = cfg();
  assert.ok(entryBlockers(freshLedger("d"), ctx({ balanceSol: 0.07 }), c).some((b) => b.startsWith("fee_reserve")));
  assert.deepEqual(entryBlockers(freshLedger("d"), ctx({ balanceSol: 0.0703 }), c), []);
});

test("daily loss cap and max trades per day", () => {
  const c = cfg();
  assert.ok(entryBlockers({ ...freshLedger("d"), realizedPnlSol: -0.1 }, ctx(), c).some((b) => b.startsWith("daily_loss_cap")));
  assert.ok(entryBlockers({ ...freshLedger("d"), entries: 5 }, ctx(), c).some((b) => b.startsWith("max_trades_per_day")));
  const strict = cfg((x) => (x.risk.count_open_position_as_full_loss = true));
  assert.ok(entryBlockers({ ...freshLedger("d"), realizedPnlSol: -0.06 }, ctx(), strict).some((b) => b.startsWith("daily_loss_cap_with_open_risk")));
});

test("kill switch: external flag, and automatic trip on daily loss", () => {
  const c = cfg();
  assert.ok(entryBlockers(freshLedger("d"), ctx({ killSwitchExternal: true }), c).includes("kill_switch_flag"));
  let l = recordClose(freshLedger("d"), -0.1, c);
  assert.equal(l.killTripped, false);
  l = recordClose(l, -0.05, c);
  assert.equal(l.killTripped, true);
  assert.ok(entryBlockers(l, ctx(), c).some((b) => b.startsWith("kill_switch_tripped")));
});

test("non-bot holdings block new buys", () => {
  assert.ok(entryBlockers(freshLedger("d"), ctx({ nonBotHoldings: ["DSP"] }), cfg()).some((b) => b.startsWith("non_bot_holdings")));
});

test("day boundary is America/Chicago", () => {
  const c = cfg();
  // 05:59 UTC on Dec 2 is 23:59 on Dec 1 in Chicago
  assert.equal(dayKey(Date.UTC(2026, 11, 2, 5, 59), "America/Chicago"), "2026-12-01");
  assert.equal(dayKey(Date.UTC(2026, 11, 2, 6, 0), "America/Chicago"), "2026-12-02");
  const l = { ...freshLedger("2026-12-01"), realizedPnlSol: -0.1, entries: 5 };
  assert.equal(rollLedger(l, Date.UTC(2026, 11, 2, 5, 59), c), l);
  assert.deepEqual(rollLedger(l, Date.UTC(2026, 11, 2, 6, 1), c), freshLedger("2026-12-02"));
});

test("optional trading hours", () => {
  const c = cfg((x) => (x.risk.trading_hours.enabled = true));
  assert.equal(withinTradingHours(Date.UTC(2026, 11, 1, 6, 30), c), false); // 00:30 Chicago
  assert.equal(withinTradingHours(Date.UTC(2026, 11, 1, 18, 0), c), true); // 12:00 Chicago
});

test("config refuses unsafe values", () => {
  const base = cfg();
  const bad = (mut: (x: typeof base) => void) => {
    const c = structuredClone(base);
    mut(c);
    assert.throws(() => validateConfig(c));
  };
  bad((x) => (x.position.buy_size_sol = 0.1));
  bad((x) => (x.universe.entry_mc_max_usd = 50_000));
  bad((x) => (x.bundler.hard_cap = 40));
  bad((x) => (x.exits.tp1_pct = 0));
  bad((x) => (x.exits.hard_stop_pct = 30));
  bad((x) => ((x as { mode: string }).mode = "yolo"));
  bad((x) => (x.position.one_position_at_a_time = false));
});

test("live needs every lock", () => {
  const c = cfg((x) => (x.mode = "live"));
  const env = { GMGN_API_KEY: "k", GMGN_PRIVATE_KEY: "p", GMGN_BOT_WALLET: "w" };
  const s = readSecrets(c, env);
  assert.ok(liveLocks(c, s, env).some((m) => m.includes("BOT_LIVE_CONFIRM")));
  assert.ok(liveLocks(c, s, { ...env, BOT_LIVE_CONFIRM: "I_UNDERSTAND" }).some((m) => m.includes("free plan")));
  const plus = cfg((x) => {
    x.mode = "live";
    x.gmgn.plan = "plus";
  });
  assert.deepEqual(liveLocks(plus, s, { ...env, BOT_LIVE_CONFIRM: "I_UNDERSTAND" }), []);
  assert.ok(liveLocks(cfg(), s, { ...env, BOT_LIVE_CONFIRM: "I_UNDERSTAND" }).includes("config mode is not live"));
});

test("secrets are redacted from anything written", () => {
  const pem = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIabc\n-----END PRIVATE KEY-----";
  const out = redact(`err ${pem} key=supersecretapikey`, ["supersecretapikey"]);
  assert.ok(!out.includes("MC4CAQ"));
  assert.ok(!out.includes("supersecretapikey"));
});
