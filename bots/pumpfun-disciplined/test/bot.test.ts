import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Alerts } from "../src/alerts.js";
import { Bot } from "../src/bot.js";
import type { BotConfig } from "../src/config.js";
import { PaperExecutor } from "../src/exec/paper.js";
import type { GmgnApi } from "../src/gmgn/api.js";
import { freshLedger } from "../src/risk/risk.js";
import { CsvLog, DECISION_COLUMNS, TRADE_COLUMNS } from "../src/state/store.js";
import type { BotState } from "../src/state/types.js";
import { SOL_MINT } from "../src/util/num.js";
import { candles, cfg, holders, MINT, snap, trench } from "./helpers.js";

const BASE = 0.0000125;

function harness(prices: number[], mutate?: (c: BotConfig) => void) {
  const dir = mkdtempSync(join(tmpdir(), "pfbot-"));
  const c = cfg((x) => {
    x.entry.tick_seconds = 0.001;
    x.logging = { dir, decisions_csv: join(dir, "decisions.csv"), trades_csv: join(dir, "trades.csv"), state_file: join(dir, "state.json"), alerts_log: join(dir, "alerts.log") };
    x.risk.kill_switch_file = join(dir, "KILL");
    mutate?.(x);
  });
  let clock = Date.UTC(2026, 11, 1, 18, 0, 0);
  const now = () => clock;
  const nowSec = () => Math.floor(clock / 1000);
  const queue = [...prices];
  let current = queue[0]! * BASE;
  const api = {
    async trenches(o: { types?: string[] }) {
      return o.types?.includes("new_creation") ? [trench({ createdTs: nowSec() - 300 })] : [];
    },
    async snapshot() {
      return snap({ priceUsd: current, createdTs: nowSec() - 300, fetchedAtMs: clock });
    },
    async holders() {
      return holders();
    },
    async kline() {
      return candles();
    },
    async priceOnly(addr: string) {
      if (addr === SOL_MINT) return { priceUsd: 150, liquidityUsd: 0, raw: {} };
      clock += 1500;
      if (queue.length) current = queue.shift()! * BASE;
      return { priceUsd: current, liquidityUsd: 9000, raw: { price: { buy_volume_1m: 1600, sell_volume_1m: 900 } } };
    },
  } as unknown as GmgnApi;
  const state: BotState = { version: 1, mode: "paper", ledger: freshLedger("2026-12-01"), balanceSol: 0.5, closedPositions: 0 };
  const exec = new PaperExecutor(c, state.balanceSol, (b) => (state.balanceSol = b));
  const bot = new Bot({
    cfg: c,
    api,
    exec,
    state,
    decisions: new CsvLog(c.logging.decisions_csv, DECISION_COLUMNS),
    trades: new CsvLog(c.logging.trades_csv, TRADE_COLUMNS),
    alerts: new Alerts(c.logging.alerts_log, [], ""),
    env: {},
    now,
  });
  const csv = (p: string) => readFileSync(p, "utf-8").trim().split("\n").slice(1);
  return { bot, state, c, dir, csv, advance: (ms: number) => (clock += ms) };
}

test("paper end-to-end: scout -> analyst -> pullback entry -> TP1 -> TP2 -> trail exit, all logged", async () => {
  const entry = [1.0, 1.1, 1.2, 1.12, 1.06, 1.07, 1.065, 1.07, 1.068];
  // after the buy at ~1.068 (+2% paper slippage): run to 2.3x, then dump
  const after = [1.2, 1.4, 1.7, 2.0, 2.3, 2.4, 2.2, 1.9, 1.6, 1.2];
  const h = harness([...entry, ...after]);
  await h.bot.step(); // scan, watch, buy
  assert.ok(h.state.position, "position opened");
  assert.equal(h.state.ledger.entries, 1);
  for (let i = 0; i < after.length + 2 && h.state.position; i++) await h.bot.step();
  assert.equal(h.state.position, undefined, "position closed");

  const trades = h.csv(h.c.logging.trades_csv).map((l) => l.split(","));
  const sides = trades.map((r) => `${r[5]}:${r[6]}`);
  assert.equal(sides[0]!.split(":")[0], "buy");
  assert.ok(sides.includes("sell:tp1"), sides.join(" "));
  assert.ok(sides.includes("sell:tp2"), sides.join(" "));
  assert.ok(sides.includes("sell:trail_stop"), sides.join(" "));
  const close = trades.find((r) => r[5] === "close")!;
  assert.ok(Number(close[15]) > 0, `closed in profit: ${close[15]}`);
  assert.ok(h.state.balanceSol > 0.5);
  assert.equal(h.state.closedPositions, 1);

  const decisions = h.csv(h.c.logging.decisions_csv).join("\n");
  assert.match(decisions, /,scout,.*,pass,/);
  assert.match(decisions, /,analyst,.*,pass,/);
});

test("paper: green-run-only tape never buys", async () => {
  const climb = Array.from({ length: 80 }, (_, i) => 1 + i * 0.01);
  const h = harness(climb, (x) => (x.entry.watch_seconds = 30));
  await h.bot.step();
  assert.equal(h.state.position, undefined);
  assert.match(h.csv(h.c.logging.decisions_csv).join("\n"), /,entry,.*,no_entry,/);
});

test("kill switch file halts new entries", async () => {
  const h = harness([1.0, 1.1, 1.2, 1.12, 1.06, 1.07, 1.065, 1.07, 1.068]);
  writeFileSync(h.c.risk.kill_switch_file, "x");
  await h.bot.step();
  assert.equal(h.state.position, undefined);
  assert.match(h.csv(h.c.logging.decisions_csv).join("\n"), /entries_blocked,kill_switch_flag/);
});

test("time stop closes a flat position after N minutes", async () => {
  const h = harness([1.0, 1.1, 1.2, 1.12, 1.06, 1.07, 1.065, 1.07, 1.068, 1.1]);
  await h.bot.step();
  assert.ok(h.state.position);
  h.advance(15 * 60_000);
  await h.bot.step();
  assert.equal(h.state.position, undefined);
  const close = h.csv(h.c.logging.trades_csv).find((l) => l.includes(",close,"))!;
  assert.match(close, /time_stop/);
});
