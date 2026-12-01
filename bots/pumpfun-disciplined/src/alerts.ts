import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redact } from "./state/store.js";

export type Level = "info" | "warn" | "critical";

/**
 * Operator alerts: console, an alerts log, and optionally a webhook (BOT_ALERT_WEBHOOK_URL).
 * Like the old routine, the bot is quiet except for buys, sells, unexplained balance changes,
 * kill-switch events and anything that needs a human.
 */
export class Alerts {
  constructor(
    private readonly logPath: string,
    private readonly secrets: (string | undefined)[],
    private readonly webhookUrl = process.env.BOT_ALERT_WEBHOOK_URL,
  ) {
    mkdirSync(dirname(logPath), { recursive: true });
  }

  async send(level: Level, text: string): Promise<void> {
    const line = redact(`${new Date().toISOString()} [${level.toUpperCase()}] ${text}`, this.secrets);
    (level === "info" ? console.log : console.error)(line);
    appendFileSync(this.logPath, line + "\n");
    if (!this.webhookUrl) return;
    try {
      await fetch(this.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: line, text: line }),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      // alerts must never crash the bot
    }
  }
}
