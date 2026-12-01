import type { Plan } from "../config.js";

/** GMGN plan buckets from the gmgn-skills docs: rate/capacity per second. */
export const PLAN_BUCKETS: Record<Plan, { rate: number; capacity: number }> = {
  free: { rate: 5, capacity: 5 },
  plus: { rate: 20, capacity: 20 },
  pro: { rate: 50, capacity: 50 },
};

/** Route weights from the gmgn-skills docs. */
export const WEIGHTS = {
  tokenInfo: 1,
  tokenSecurity: 1,
  tokenHolders: 5,
  kline: 2,
  trenches: 2,
  tokenBalance: 2,
  holdings: 2,
  userInfo: 2,
  quote: 10,
  swap: 10,
  orderGet: 5,
  strategyCreate: 5,
  strategyCancel: 2,
  strategyList: 1,
} as const;

export class PlanTooSmallError extends Error {}

/**
 * Client-side leaky bucket that mirrors GMGN's server-side one, so the bot slows itself down
 * instead of collecting 429s (which can extend into 5-minute bans).
 */
export class WeightedLimiter {
  private tokens: number;
  private last: number;
  private queue: Promise<void> = Promise.resolve();
  private pausedUntilMs = 0;

  constructor(
    private readonly rate: number,
    private readonly capacity: number,
    private readonly now: () => number = Date.now,
  ) {
    this.tokens = capacity;
    this.last = now();
  }

  static forPlan(plan: Plan): WeightedLimiter {
    const b = PLAN_BUCKETS[plan];
    return new WeightedLimiter(b.rate, b.capacity);
  }

  canEverAfford(weight: number): boolean {
    return weight <= this.capacity;
  }

  /** Server told us to back off (429 reset_at). Every caller waits until then. */
  pauseUntil(ms: number): void {
    this.pausedUntilMs = Math.max(this.pausedUntilMs, ms);
  }

  acquire(weight: number): Promise<void> {
    if (!this.canEverAfford(weight)) {
      return Promise.reject(new PlanTooSmallError(`route weight ${weight} exceeds plan capacity ${this.capacity}`));
    }
    const run = async () => {
      for (;;) {
        const t = this.now();
        if (t < this.pausedUntilMs) {
          await delay(this.pausedUntilMs - t);
          continue;
        }
        this.tokens = Math.min(this.capacity, this.tokens + ((t - this.last) / 1000) * this.rate);
        this.last = t;
        if (this.tokens >= weight) {
          this.tokens -= weight;
          return;
        }
        await delay(Math.ceil(((weight - this.tokens) / this.rate) * 1000));
      }
    };
    const p = this.queue.then(run);
    this.queue = p.catch(() => undefined);
    return p;
  }
}

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
