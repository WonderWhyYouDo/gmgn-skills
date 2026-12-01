# pumpfun-disciplined

A disciplined pump.fun trading bot on the official GMGN OpenAPI (`gmgn-cli` 1.7.2, pinned). It applies the Scout and Analyst rules from the November 21–23, 2026 live run, then takes profit at **+50%**, no exceptions.

> **Risk.** Memecoin trading is high risk. Tokens go to zero, and stops can fill far below plan (a −30% stop filled near −43% in the live run). This is software, not financial advice. **Paper mode is the default.** Go live only with a dedicated wallet, tiny size, and your own explicit confirmation.

## How it trades

| Stage | What happens | Code |
|---|---|---|
| Scout | Every 15s, pull new pump.fun launches in the $8K–$25K band. Apply cheap filters: Pump.fun + `pump` suffix, 1–15 min real age, MC band, ≥30 holders, volume floor, bundler ≤35%, dev not sold, no brand clones / stablecoin lookalikes / copycats of runners. | `src/filters/scout.ts` |
| Analyst | Top 3 by score. Mint/freeze renounced, phishing <10%, dev rule, serial bundled deployer, top-10 <30% **excluding the bonding curve**, snipers <10%, tiered bundler rule (≤25 / 25–30 with momentum / 30–35 with smart money / never >35), volume quality, buys outpacing sells, spike-and-dump (stricter under 3 min), parabolic top, −50% from high, higher lows, near-full curve. | `src/filters/analyst.ts` |
| Entry | Watch up to 90s. Buy only a 5–25% pullback whose support held for 5s, with 1-minute buys ≥ sells. Never a run of green ticks. Everything is re-checked from fresh data right before the order. | `src/filters/entry.ts` |
| Exits | TP1 +50% sells 50% → stop moves to breakeven → TP2 at 2x sells 50% of the rest (optional) → trail the remainder 30% off peak, never below entry. Hard stop −30% before TP1. Time stop at N=15 min if TP1 hasn't hit. Red flags (dev sold, smart money or bundlers dumping, post-migration liquidity pulled) sell 100%. | `src/exits/engine.ts` |
| Risk | One position, 0.05 SOL, 0.02 SOL fee reserve, daily loss cap, max trades/day, kill switch (file, env flag, or automatic on daily loss), optional trading hours, America/Chicago day boundary. Live: refuses to buy while the wallet holds tokens the bot didn't buy. | `src/risk/risk.ts` |

Every decision goes to `logs/decisions.csv` with the exact rule and number behind it. Every fill goes to `logs/trades.csv`. Alerts go to the console, `logs/alerts.log`, and optionally a webhook. State is written atomically to `logs/state.json`, and an open position is recovered on restart.

### Where the stops live

- **Paper:** the local engine enforces every exit, checking every 2 seconds against GMGN's mark price. Fills apply 1% fee + 2% slippage per side, plus priority and tip fees, at the *observed* price. A gap through a stop is not smoothed over.
- **Live:** the buy carries a server-side ladder (`--condition-orders`, `hold_amount`): TP1, TP2, hard stop, and a trailing order that activates at +50% with a 30% drawdown. GMGN runs these on its servers, so they work while the bot is down. With those numbers the trail cannot fire below 1.5 × 0.7 = **1.05× entry**, which gives the remainder breakeven protection server-side. The bot then:
  1. checks the ladder is actually running (strategy creation is best-effort);
  2. places a fallback stop-loss order if the ladder is missing, and exits if that fails too (the "always a working stop" rule);
  3. enforces the time stop, breakeven and red flags locally, cancelling the server orders first so nothing double-sells;
  4. acts as a watchdog: if a server trigger is clearly passed for 10s with no action, it sells itself.

## Setup

```bash
cd bots/pumpfun-disciplined
npm install
npm test                 # 51 tests: GIB / kit / clone / fake-volume cases, every exit path, risk limits, a full paper run
```

Secrets come **only** from environment variables (see `.env.example`). Never put them in the YAML or in chat.

| Variable | What it is |
|---|---|
| `GMGN_API_KEY` | Your GMGN OpenAPI key (gmgn.ai/ai). Needed even for paper mode, which uses real market data. |
| `GMGN_PRIVATE_KEY` | GMGN's **request-signing key** (Ed25519 PEM). It is not a Solana wallet key. Live only. |
| `GMGN_BOT_WALLET` | Public address of the GMGN trading wallet bound to the API key. Live only. |
| `BOT_LIVE_CONFIRM` | Must be `I_UNDERSTAND` for live. A second lock on top of `mode: live`. |
| `BOT_KILL_SWITCH` | `1` halts new entries. |
| `BOT_ALERT_WEBHOOK_URL` | Optional Discord / Slack-style webhook. |

**Custody.** With the GMGN API, trades execute from the GMGN-managed wallet bound to your API key. The bot never sees a wallet private key. Create a fresh GMGN wallet and API key used only by this bot, fund it with only what you accept losing (e.g. 0.3 SOL), and never trade it by hand.

```bash
npm run doctor           # config, secrets present?, live locks, GMGN connectivity
npm run paper            # start in paper mode
npm run status           # open position, today's P&L
npm run bot -- report    # closed trades, win rate, exits by reason
npm run bot -- kill      # halt new entries now (unkill to clear)
```

Requires Node 22 or newer (`node --version`). On Node 22 behind an HTTPS proxy, run with `NODE_USE_ENV_PROXY=1`. GMGN does not support IPv6.

### Windows (PowerShell)

Windows PowerShell 5.1 has no `&&`, and its default execution policy blocks `npm.ps1`. Use `npm.cmd`, run one command per line, and set variables with `$env:`:

```powershell
cd C:\path\to\gmgn-skills\bots\pumpfun-disciplined
npm.cmd install
npm.cmd test
$env:GMGN_API_KEY = Read-Host "GMGN API key"   # typed, not pasted into any chat; lasts for this window only
npm.cmd run doctor
npm.cmd run paper
```

To use plain `npm` instead, allow local scripts for your user once: `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`.

## Before going live

1. Run paper mode long enough to get a real sample (aim for 50+ closed trades). Check `report` against the math below.
2. Confirm every **CONFIRM** value in `config/pumpfun-bot.yaml`: `time_stop_minutes`, `daily_loss_cap_sol`, `kill_switch_daily_loss_sol`, `max_trades_per_day`, `exit_slippage_ladder_pct`, `tp2_enabled`, `buy_slippage_pct`, fees.
3. Upgrade GMGN to Plus or Pro. The swap route has weight 10 and the Free bucket holds 5.
4. Set `mode: live`, `BOT_LIVE_CONFIRM=I_UNDERSTAND`, the plan, and the three GMGN variables. `npm run doctor` must say "all locks satisfied".
5. Watch the first live trade's alerts. The bot logs what GMGN reports for the ladder (including the slippage the attached exits use). Confirm it matches the plan.

## The math

The smallest winner (TP1 on half, remainder out at breakeven) is about +25% before costs. Paper costs are about 6% of position per round trip. A realistic loser is about −43%. If most winners are that minimum, you need a win rate near 68% to break even. That falls toward ~45% only if the trailing remainder regularly catches bigger runs. `report` shows which side of that line the filters land on.

## Open questions for the operator

- **Dev rule.** The baseline has `dev_hold_pct_max: 0` and `skip_if_dev_sold: true`. Together these reject nearly every token whose dev bought at launch. `doctor` warns about it. Watch the `dev_holds` / `dev_sold` counts in `decisions.csv`, then choose (e.g. `dev_hold_pct_max: 5` and keep `skip_if_dev_sold`).
- **Slippage vs. fills.** A tight cap can leave a stop unfilled in a crash. `stop_breach_policy: exit_anyway` (default) walks the 5 → 10 → 20% ladder. `hold_and_alert` holds and alerts instead.

## Not verified yet

This build was written and tested in a cloud environment whose network policy blocks `openapi.gmgn.ai`. The parsing follows GMGN's own skill docs and source, and is covered by unit tests, but has **not** run against live responses. The first `npm run doctor` and a short paper run on your machine will show any field-name mismatch (look for `snapshot_error` / `analyst … error` rows). Undocumented fields that are parsed defensively: the SOL balance field of `wallet_token_balance`, and the exact `order_type` GMGN assigns to ladders created by a swap (read back from `order strategy list`).
