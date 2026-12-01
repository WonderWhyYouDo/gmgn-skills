/** Name/symbol checks: brand clones, stablecoin lookalikes, copycats of tokens that already ran. */

export function normName(s: string): string {
  return s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[̀-ͯ]/g, "")
    .replace(/[0o]/g, "o")
    .replace(/[1l|i!]/g, "i")
    .replace(/[^a-z]/g, "");
}

const STABLE_RE = /^(usd[a-z]?|usdt|usdc|dai|pyusd|fdusd|tusd|busd|usde|eurc|tether|stable)/;

export function isStablecoinLookalike(symbol: string, name: string): boolean {
  const s = normName(symbol);
  const n = normName(name);
  return STABLE_RE.test(s) || /tether|usdcoin|stablecoin/.test(n);
}

export function brandHit(symbol: string, name: string, blocklist: string[]): string | undefined {
  const s = normName(symbol);
  const n = normName(name);
  for (const b of blocklist) {
    const nb = normName(b);
    if (nb.length >= 3 && (s.includes(nb) || n.includes(nb))) return b;
  }
  return undefined;
}

/**
 * Remembers tokens that already ran, so later tokens with the same name or ticker
 * are treated as copycats. Entries expire after `ttlMs`.
 */
export class RunnerRegistry {
  private readonly seen = new Map<string, { mint: string; atMs: number }>();
  constructor(private readonly ttlMs = 24 * 3600 * 1000) {}

  add(mint: string, symbol: string, name: string, atMs: number): void {
    for (const k of [normName(symbol), normName(name)]) if (k.length >= 3) this.seen.set(k, { mint, atMs });
  }

  /** Returns the original runner's mint when this token copies it. */
  copycatOf(mint: string, symbol: string, name: string, nowMs: number): string | undefined {
    for (const k of [normName(symbol), normName(name)]) {
      const hit = this.seen.get(k);
      if (!hit) continue;
      if (nowMs - hit.atMs > this.ttlMs) {
        this.seen.delete(k);
        continue;
      }
      if (hit.mint !== mint) return hit.mint;
    }
    return undefined;
  }

  size(): number {
    return this.seen.size;
  }
}
