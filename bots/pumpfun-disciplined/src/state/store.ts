import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BotState } from "./types.js";

export function loadState(path: string): BotState | undefined {
  if (!existsSync(path)) return undefined;
  const s = JSON.parse(readFileSync(path, "utf-8")) as BotState;
  if (s.version !== 1) throw new Error(`unsupported state version ${String((s as { version?: unknown }).version)}`);
  return s;
}

/** Atomic write: a crash mid-write never leaves a half-written state file. */
export function saveState(path: string, state: BotState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, path);
}

const SECRET_PATTERNS = [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g];

/** Defensive scrub before anything reaches disk or a webhook. */
export function redact(text: string, secrets: (string | undefined)[] = []): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, "[REDACTED_KEY]");
  for (const s of secrets) if (s && s.length >= 8) out = out.split(s).join("[REDACTED]");
  return out;
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export class CsvLog {
  constructor(
    private readonly path: string,
    private readonly columns: string[],
    private readonly secrets: (string | undefined)[] = [],
  ) {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, columns.join(",") + "\n");
  }

  write(row: Record<string, unknown>): void {
    const line = this.columns.map((c) => csvCell(row[c])).join(",");
    appendFileSync(this.path, redact(line, this.secrets) + "\n");
  }
}

export const DECISION_COLUMNS = ["ts", "mode", "stage", "mint", "symbol", "outcome", "reasons", "notes", "details"];
export const TRADE_COLUMNS = ["ts", "mode", "position_id", "mint", "symbol", "side", "reason", "fraction", "tokens", "sol", "price_usd", "trigger_usd", "gap_pct", "order_id", "tx", "pnl_sol", "notes"];
