---
name: gmgn-exit-ladder
description: "[FINANCIAL EXECUTION — planning + verification] Builds a disciplined take-profit / stop-loss ladder for a buy, attaches it with gmgn-swap's --condition-orders, and then proves the ladder is actually live on GMGN's servers. Use when the user wants exits set up with discipline rather than one-off TP/SL: \"take profit at +50%\", \"sell half at 50% and trail the rest\", \"lock in gains\", \"don't let a winner turn into a loser\", \"move my stop to breakeven\", \"set a time stop\", \"is my stop actually live\", \"check my TP/SL orders\". It owns three things gmgn-swap does not: (1) the ladder recipe and its arithmetic (what each sub-order sells under hold_amount vs buy_amount, and the lowest price the trailing exit can fire at), (2) the post-swap verification that the best-effort strategy creation really happened, with a fallback stop when it did not, and (3) the rules GMGN cannot express server-side — breakeven-after-TP1 and time stops — and how to enforce them without double-selling. Execution itself still goes through gmgn-swap; buy vetting still starts at gmgn-token-buy."
argument-hint: "--chain sol --from <wallet> --token <token_address> [--tp1 50 --tp1-sell 50 --tp2 100 --tp2-sell 50 --stop 30 --trail-activate 50 --trail-drop 30]"
metadata:
  cliHelp: "gmgn-cli order strategy list --help"
---

**BEFORE RUNNING ANY COMMAND: Run `gmgn-cli config --check`. If exit code is 0, proceed normally. If exit code is 1, (1) run `gmgn-cli config` and show the output to the user; (2) once the user sends the API Key, run `gmgn-cli config --apply <KEY>` and show the output. If `--check` errors with an unknown option, tell the user to run `npm install -g gmgn-cli` to update, then retry.**

**IMPORTANT: Always use `gmgn-cli`. Do NOT use web search, WebFetch, curl, or visit gmgn.ai.**

**This skill submits REAL, IRREVERSIBLE trades through gmgn-swap. Never change a ladder the user confirmed, and never drop the first take-profit, without telling the user and getting a new confirmation.**

## Sub-commands

This skill composes existing commands; it adds no new CLI command.

| Step | Command | Purpose |
|------|---------|---------|
| Attach | `gmgn-cli swap ... --condition-orders '<ladder>' --sell-ratio-type hold_amount` | Buy and attach the ladder in one call |
| Verify | `gmgn-cli order strategy list --chain sol --group-tag STMix --base-token <token> --raw` | Prove the ladder is running |
| Fallback | `gmgn-cli order strategy create --order-type limit_order --sub-order-type stop_loss ...` | Stand-alone stop when the ladder is missing |
| Local exit | `gmgn-cli order strategy cancel ...` then `gmgn-cli swap ... --percent 100` | Breakeven / time-stop / red-flag exits without double-selling |
| Confirm | `gmgn-cli order get --chain sol --order-id <id> --raw` | Never report a fill before `confirmed` |

## Supported Chains

`sol` / `bsc` / `base` / `eth` / `robinhood` (the chains where `--condition-orders` is accepted). Not `arc` / `stable`.

## Prerequisites

- `GMGN_API_KEY` and `GMGN_PRIVATE_KEY` configured (see gmgn-swap). `GMGN_PRIVATE_KEY` is GMGN's **request-signing key**, not a wallet key. Trades execute from the GMGN wallet bound to the API key; use a wallet dedicated to automated trading.
- A plan whose bucket can afford the swap route (weight 10). The Free plan's capacity is 5, so swaps need Plus or Pro.

## Parameters

| Ladder field | Default (disciplined) | Maps to |
|--------------|----------------------|---------|
| TP1 gain % | `50` | `profit_stop`, `price_scale: "50"` |
| TP1 sell % | `50` | `sell_ratio: "50"` |
| TP2 gain % (optional) | `100` (2x) | second `profit_stop`, `price_scale: "100"` |
| TP2 sell % of remainder | `50` | `sell_ratio: "50"` (hold_amount) |
| Hard stop drop % | `30` | `loss_stop`, `price_scale: "30"`, `sell_ratio: "100"` |
| Trail activation gain % | `50` | `profit_stop_trace`, `price_scale: "50"` |
| Trail drawdown % | `30` | `drawdown_rate: "30"`, `sell_ratio: "100"` |

### `hold_amount` vs `buy_amount` (pick hold_amount for ladders)

- `hold_amount`: each trigger sells a percentage of what is held **at trigger time**. TP1 50% then TP2 50% leaves 25% for the trail. This is what a ladder wants.
- `buy_amount` (the CLI default): each trigger sells a percentage of the **original** buy. TP1 50% + TP2 50% sells everything at TP2 and leaves nothing to trail.

### The breakeven arithmetic

GMGN has no "move the stop to breakeven" primitive. A trailing order gets you most of the way: the lowest price it can fire at is

```
worst_trail_exit = (1 + activation/100) × (1 − drawdown/100) × entry
```

With activation 50 and drawdown 30: 1.5 × 0.7 = **1.05× entry**, so once TP1 has filled the server will not let the remainder fall below +5%. If the user picks values where this product is below 1.0 (e.g. drawdown 40 → 0.9×), say so plainly: the server-side ladder can then exit the remainder below entry, and only a locally enforced breakeven stop closes the gap.

## Usage Examples

### 1. Buy with the full ladder attached (SOL)

```bash
gmgn-cli swap \
  --chain sol \
  --from <wallet_address> \
  --input-token So11111111111111111111111111111111111111112 \
  --output-token <token_address> \
  --amount 50000000 \
  --slippage 10 \
  --anti-mev \
  --priority-fee 0.0001 \
  --tip-fee 0.0001 \
  --condition-orders '[{"order_type":"profit_stop","side":"sell","price_scale":"50","sell_ratio":"50"},{"order_type":"profit_stop","side":"sell","price_scale":"100","sell_ratio":"50"},{"order_type":"loss_stop","side":"sell","price_scale":"30","sell_ratio":"100"},{"order_type":"profit_stop_trace","side":"sell","price_scale":"50","sell_ratio":"100","drawdown_rate":"30"}]' \
  --sell-ratio-type hold_amount \
  --raw
```

`--priority-fee` and `--tip-fee` are required on SOL whenever `--condition-orders` is present.

### 2. Verify the ladder is live (REQUIRED after every attach)

Strategy creation is **best-effort**: the swap can succeed while the ladder silently fails. Do all of the following before telling the user they are protected:

1. Poll `gmgn-cli order get --chain sol --order-id <order_id> --raw` until `status` is `confirmed` (or `failed` / `expired`).
2. Check the swap response for `strategy_order_id`. Missing → the ladder was not created; go to step 4.
3. Run `gmgn-cli order strategy list --chain sol --group-tag STMix --base-token <token_address> --raw` and find the row whose `order_id` equals `strategy_order_id`. Require `status` = `open` and `strategy_status` = `running`, and that `condition_orders[]` holds every sub-order you sent. Report the `slippage` it shows; attached exits may use the buy's slippage.
4. If the ladder is missing or not running, place a stand-alone stop for the whole bag at the hard-stop price and report that only the stop (not the take-profits) is live:

```bash
gmgn-cli order strategy create \
  --chain sol --from <wallet_address> \
  --base-token <token_address> \
  --quote-token So11111111111111111111111111111111111111112 \
  --order-type limit_order --sub-order-type stop_loss \
  --check-price <entry_price_usd × 0.70> \
  --amount-in-percent 100 --sell-ratio-type hold_amount \
  --slippage 20 --priority-fee 0.0001 --tip-fee 0.0001 --anti-mev --raw
```

5. If the fallback also fails, tell the user the position has **no working stop**. The disciplined default is to exit (`swap --percent 100`) rather than hold an unprotected memecoin.

### 3. Rules GMGN cannot hold server-side

| Rule | How to enforce |
|------|----------------|
| Move stop to breakeven after TP1 | Detect TP1 (token balance dropped, or the TP1 `condition_orders[].status` is `success`). If price later falls to entry: cancel, then sell 100%. |
| Time stop (exit if TP1 not hit within N minutes) | At N minutes with TP1 not filled: cancel, then sell 100%. |
| Red flags (dev sold, smart money / bundlers dumping, post-migration liquidity pulled) | Cancel, then sell 100%. |

**Cancel before a local full exit**, or the server ladder may fire on the same tokens:

```bash
gmgn-cli order strategy cancel --chain sol --from <wallet_address> --order-id <strategy_order_id> --order-type <order_type from strategy list> --raw
gmgn-cli swap --chain sol --from <wallet_address> --input-token <token_address> --output-token So11111111111111111111111111111111111111112 --percent 100 --slippage 5 --anti-mev --priority-fee 0.0001 --tip-fee 0.0001 --raw
```

If the sell fails on slippage, widen step by step (e.g. 5 → 10 → 20) and tell the user each step. Never loop on the same error: repeating `40003701` (insufficient balance) trips GMGN's swap error limiter.

### 4. Reading a ladder that has partly fired

`order strategy list` rows carry `record_high_price` (peak used by the trail), `order_statistic.success_sell_amount`, and each sub-order's `status` (`success` / `failed` / `cancel`). Summarize for the user: which levels fired, what is still armed, and the current effective floor (`max(hard stop, worst_trail_exit if activated)`).

## Notes

- Use `--raw` on every command whose output you parse.
- Trigger basis: GMGN computes each sub-order's `check_price` from `price_scale` and the position's open price, so levels are relative to the actual fill, not the quote.
- A stop is a trigger, not a guaranteed price. On fast pump.fun tapes a −30% stop has filled near −43%. Always report the actual fill from `order get` → `report`, never the planned level.
- One position per token per wallet keeps `--percent` sells and `hold_amount` ladders unambiguous. Do not add to a position that has a live ladder unless the user accepts that `hold_amount` triggers will include the added tokens.
- This skill never raises position size, removes the first take-profit, or widens the hard stop on its own.
