// The official GMGN client from the gmgn-cli package (pinned). We reuse it instead of
// re-implementing request signing. Importing it has no side effects.
import { OpenApiClient, type StrategyConditionOrder } from "gmgn-cli/dist/client/OpenApiClient.js";
import type { BotConfig, Secrets } from "../config.js";
import { num, opt, SOL_MINT, str } from "../util/num.js";
import { WeightedLimiter, WEIGHTS } from "./limiter.js";
import { holderStats, normalizeKline, normalizeSnapshot, normalizeTrenches } from "./normalize.js";
import type { Candle, HolderStats, TokenSnapshot, TrenchToken } from "./types.js";

const CHAIN = "sol";
const HOST = "https://openapi.gmgn.ai";

export interface ApiErrorInfo {
  status?: number;
  apiError?: string;
  apiCode?: number | string;
  resetAtUnix?: number;
  message: string;
}

export function describeError(err: unknown): ApiErrorInfo {
  const e = (err ?? {}) as Record<string, unknown>;
  return {
    status: opt(e.status),
    apiError: e.apiError ? str(e.apiError) : undefined,
    apiCode: (e.apiCode as number | string | undefined) ?? undefined,
    resetAtUnix: opt(e.resetAtUnix),
    message: err instanceof Error ? err.message : str(err),
  };
}

export interface OrderStatus {
  orderId: string;
  status: string; // pending | processed | confirmed | failed | expired | successful
  hash: string;
  strategyOrderId?: string;
  errorCode?: string;
  errorStatus?: string;
  inputAmount?: string;
  outputAmount?: string;
  inputDecimals?: number;
  outputDecimals?: number;
  priceUsd?: number;
}

export interface StrategyOrderView {
  orderId: string;
  orderType: string;
  status: string; // open | closed
  strategyStatus: string; // running | stopped
  baseToken: string;
  openPrice?: number;
  recordHighPrice?: number;
  slippage?: number;
  tokenBalance?: string;
  conditions: { cid: string; orderType: string; priceScale?: string; sellRatio: string; checkPrice?: string; status: string }[];
}

/** Thin, rate-limited, typed wrapper over the official GMGN client. Solana only. */
export class GmgnApi {
  private readonly client: OpenApiClient;
  readonly limiter: WeightedLimiter;

  constructor(cfg: BotConfig, secrets: Secrets, limiter?: WeightedLimiter) {
    if (!secrets.apiKey) throw new Error(`${cfg.gmgn.api_key_env} is not set`);
    this.client = new OpenApiClient({ apiKey: secrets.apiKey, privateKeyPem: secrets.signingKeyPem, host: HOST });
    this.limiter = limiter ?? WeightedLimiter.forPlan(cfg.gmgn.plan);
  }

  private async call<T>(weight: number, fn: () => Promise<T>): Promise<T> {
    await this.limiter.acquire(weight);
    try {
      return await fn();
    } catch (err) {
      const info = describeError(err);
      if (info.apiError?.startsWith("RATE_LIMIT") && info.resetAtUnix) this.limiter.pauseUntil(info.resetAtUnix * 1000 + 1000);
      throw err;
    }
  }

  async trenches(opts: { platforms?: string[]; minMc?: number; maxMc?: number; limit: number; types?: string[] }): Promise<TrenchToken[]> {
    const filters: Record<string, number> = {};
    if (opts.minMc != null) filters.min_marketcap = opts.minMc;
    if (opts.maxMc != null) filters.max_marketcap = opts.maxMc;
    const data = await this.call(WEIGHTS.trenches, () =>
      this.client.getTrenches(CHAIN, opts.types, opts.platforms, opts.limit, Object.keys(filters).length ? filters : undefined),
    );
    return normalizeTrenches(data);
  }

  async snapshot(address: string): Promise<TokenSnapshot> {
    const [info, sec] = await Promise.all([
      this.call(WEIGHTS.tokenInfo, () => this.client.getTokenInfo(CHAIN, address)),
      this.call(WEIGHTS.tokenSecurity, () => this.client.getTokenSecurity(CHAIN, address)),
    ]);
    const snap = normalizeSnapshot(info, sec, Date.now());
    if (!snap.address) snap.address = address;
    return snap;
  }

  /** Cheap price-only read for the position loop (weight 1). */
  async priceOnly(address: string): Promise<{ priceUsd: number; liquidityUsd: number; raw: unknown }> {
    const info = (await this.call(WEIGHTS.tokenInfo, () => this.client.getTokenInfo(CHAIN, address))) as Record<string, unknown>;
    const price = (info?.price ?? {}) as Record<string, unknown>;
    return { priceUsd: num(price.price, 0), liquidityUsd: num(info?.liquidity, 0), raw: info };
  }

  async holders(address: string, creatorAddress: string): Promise<HolderStats> {
    const data = await this.call(WEIGHTS.tokenHolders, () => this.client.getTokenTopHolders(CHAIN, address, { limit: 100 }));
    return holderStats(data, creatorAddress);
  }

  async kline(address: string, resolution: "1m" | "30s" | "1s", fromSec: number, toSec: number): Promise<Candle[]> {
    const data = await this.call(WEIGHTS.kline, () => this.client.getTokenKline(CHAIN, address, resolution, fromSec, toSec));
    return normalizeKline(data);
  }

  /** SOL balance of the bot wallet, in SOL. Field names are not documented upstream; parsed defensively. */
  async solBalance(wallet: string): Promise<number> {
    const data = (await this.call(WEIGHTS.tokenBalance, () => this.client.getWalletTokenBalance(CHAIN, wallet, SOL_MINT))) as Record<string, unknown>;
    const v = opt(data?.balance) ?? opt(data?.amount) ?? opt((data?.token as Record<string, unknown> | undefined)?.balance);
    if (v === undefined) throw new Error("could not read SOL balance from wallet_token_balance response");
    return v;
  }

  /** Token balance (human units) of the bot wallet for one mint. */
  async tokenBalance(wallet: string, mint: string): Promise<number> {
    const data = (await this.call(WEIGHTS.tokenBalance, () => this.client.getWalletTokenBalance(CHAIN, wallet, mint))) as Record<string, unknown>;
    return opt(data?.balance) ?? opt(data?.amount) ?? 0;
  }

  /** Non-SOL holdings worth more than dustUsd (signed route). */
  async holdings(wallet: string, dustUsd: number): Promise<{ mint: string; symbol: string; usd: number }[]> {
    const data = (await this.call(WEIGHTS.holdings, () => this.client.getWalletHoldings(CHAIN, wallet, { limit: 50 }))) as Record<string, unknown>;
    const list = Array.isArray(data?.list) ? (data.list as Record<string, unknown>[]) : [];
    return list
      .map((r) => {
        const t = (r.token ?? {}) as Record<string, unknown>;
        return { mint: str(t.token_address), symbol: str(t.symbol), usd: num(r.usd_value, 0) };
      })
      .filter((h) => h.mint && h.mint !== SOL_MINT && h.usd >= dustUsd);
  }

  async quote(wallet: string, inputToken: string, outputToken: string, amountRaw: string, slippagePct: number): Promise<{ outputAmount: string; minOutput: string }> {
    const data = (await this.call(WEIGHTS.quote, () => this.client.quoteOrder(CHAIN, wallet, inputToken, outputToken, amountRaw, slippagePct))) as Record<string, unknown>;
    return { outputAmount: str(data?.output_amount), minOutput: str(data?.min_output_amount) };
  }

  async swap(p: {
    wallet: string;
    inputToken: string;
    outputToken: string;
    amountRaw?: string;
    percent?: number;
    slippagePct: number;
    antiMev: boolean;
    priorityFeeSol: number;
    tipFeeSol: number;
    conditionOrders?: StrategyConditionOrder[];
  }): Promise<OrderStatus> {
    const params = {
      chain: CHAIN,
      from_address: p.wallet,
      input_token: p.inputToken,
      output_token: p.outputToken,
      input_amount: p.percent != null ? "0" : p.amountRaw ?? "0",
      ...(p.percent != null ? { input_amount_bps: String(Math.round(p.percent * 100)) } : {}),
      slippage: p.slippagePct,
      is_anti_mev: p.antiMev,
      priority_fee: String(p.priorityFeeSol),
      tip_fee: String(p.tipFeeSol),
      ...(p.conditionOrders?.length ? { condition_orders: p.conditionOrders, sell_ratio_type: "hold_amount" } : {}),
    };
    const data = await this.call(WEIGHTS.swap, () => this.client.swap(params));
    return parseOrder(data);
  }

  async orderStatus(orderId: string): Promise<OrderStatus> {
    const data = await this.call(WEIGHTS.orderGet, () => this.client.queryOrder(orderId, CHAIN));
    return parseOrder(data);
  }

  async strategyOrders(wallet: string, baseToken?: string): Promise<StrategyOrderView[]> {
    const extra: Record<string, string | number> = { group_tag: "STMix", from_address: wallet };
    if (baseToken) extra.base_token = baseToken;
    const data = (await this.call(WEIGHTS.strategyList, () => this.client.getStrategyOrders(CHAIN, extra))) as Record<string, unknown>;
    const list = Array.isArray(data?.list) ? (data.list as Record<string, unknown>[]) : [];
    return list.map(parseStrategy);
  }

  async cancelStrategy(wallet: string, orderId: string, orderType: string): Promise<void> {
    await this.call(WEIGHTS.strategyCancel, () =>
      this.client.cancelStrategyOrder({ chain: CHAIN, from_address: wallet, order_id: orderId, order_type: orderType || undefined }),
    );
  }

  /** Stand-alone server-side stop for the whole remaining bag (fallback when attached orders failed). */
  async createStopLoss(p: { wallet: string; mint: string; checkPriceUsd: number; slippagePct: number; priorityFeeSol: number; tipFeeSol: number; antiMev: boolean }): Promise<string> {
    const data = (await this.call(WEIGHTS.strategyCreate, () =>
      this.client.createStrategyOrder({
        chain: CHAIN,
        from_address: p.wallet,
        base_token: p.mint,
        quote_token: SOL_MINT,
        order_type: "limit_order",
        sub_order_type: "stop_loss",
        check_price: String(p.checkPriceUsd),
        amount_in_percent: "100",
        sell_ratio_type: "hold_amount",
        slippage: p.slippagePct,
        priority_fee: String(p.priorityFeeSol),
        tip_fee: String(p.tipFeeSol),
        is_anti_mev: p.antiMev,
      }),
    )) as Record<string, unknown>;
    return str(data?.order_id);
  }

  async userInfo(): Promise<unknown> {
    return this.call(WEIGHTS.userInfo, () => this.client.getUserInfo());
  }
}

export function parseOrder(data: unknown): OrderStatus {
  const d = (data ?? {}) as Record<string, unknown>;
  const r = (d.report ?? {}) as Record<string, unknown>;
  return {
    orderId: str(d.order_id),
    status: str(d.status).toLowerCase(),
    hash: str(d.hash),
    strategyOrderId: d.strategy_order_id ? str(d.strategy_order_id) : undefined,
    errorCode: d.error_code ? str(d.error_code) : undefined,
    errorStatus: d.error_status ? str(d.error_status) : undefined,
    inputAmount: r.input_amount ? str(r.input_amount) : undefined,
    outputAmount: r.output_amount ? str(r.output_amount) : undefined,
    inputDecimals: opt(r.input_token_decimals),
    outputDecimals: opt(r.output_token_decimals),
    priceUsd: opt(r.price_usd),
  };
}

function parseStrategy(r: Record<string, unknown>): StrategyOrderView {
  const conds = Array.isArray(r.condition_orders) ? (r.condition_orders as Record<string, unknown>[]) : [];
  return {
    orderId: str(r.order_id),
    orderType: str(r.order_type),
    status: str(r.status),
    strategyStatus: str(r.strategy_status),
    baseToken: str(r.base_token),
    openPrice: opt(r.open_price),
    recordHighPrice: opt(r.record_high_price),
    slippage: opt(r.slippage),
    tokenBalance: r.token_balance ? str(r.token_balance) : undefined,
    conditions: conds.map((c) => ({
      cid: str(c.cid),
      orderType: str(c.order_type),
      priceScale: c.price_scale ? str(c.price_scale) : undefined,
      sellRatio: str(c.sell_ratio),
      checkPrice: c.check_price ? str(c.check_price) : undefined,
      status: str(c.status),
    })),
  };
}

export const ORDER_DONE_OK = new Set(["confirmed", "successful", "success"]);
export const ORDER_DONE_BAD = new Set(["failed", "expired"]);
