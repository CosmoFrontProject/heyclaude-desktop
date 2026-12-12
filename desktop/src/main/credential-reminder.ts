// Issue #18: remind the user before the server's claude.ai login ends. The date comes from Claude Code's turn result
// (`credential_expires_at`); no credential file is read. At most one reminder per server per local day, also across
// restarts (a small state file with the last day, keyed by a hash of the server's identity).
import { createHash } from "node:crypto";
import fs from "node:fs";
import { writePrivateAtomic } from "./state-files";

/** Reminders start this many days before the date Claude Code reports (which may be up to 3 days late). */
export const REMIND_DAYS = 7;
const DAY_MS = 86_400_000;

const dayKey = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
export const reminderKey = (identity: string) => createHash("sha256").update(identity).digest("hex").slice(0, 16);

export function credentialReminderText(expiresAt: number, now: number): string | undefined {
  const left = expiresAt - now;
  if (left > REMIND_DAYS * DAY_MS) return undefined;
  const date = new Date(expiresAt);
  const when = `${date.getMonth() + 1}月${date.getDate()}日`;
  if (left <= 0) return `服务器上的 Claude 登录可能已经到期（${when}）。如果 Claude 回答不了，请在“设置 → 服务器”里重新登录。`;
  const days = Math.ceil(left / DAY_MS);
  return `服务器上的 Claude 登录约 ${days} 天后到期（${when}，实际可能早几天）。请抽空在“设置 → 服务器”里重新登录，以免到时请求失败。`;
}

export class CredentialReminder {
  private shown: Record<string, string> = {};
  constructor(private file?: string, private now: () => number = Date.now) {
    if (!file) return;
    try {
      const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        for (const [key, day] of Object.entries(value)) if (typeof day === "string") this.shown[key] = day;
      }
    } catch { /* missing or unreadable: remind again, which is harmless */ }
  }

  /** The reminder to show now, if any; calling it marks today as reminded for this server. */
  check(identity: string, expiresAt: string): string | undefined {
    const at = Date.parse(expiresAt);
    if (!Number.isFinite(at)) return undefined;
    const now = this.now();
    const text = credentialReminderText(at, now);
    const key = reminderKey(identity);
    if (!text || this.shown[key] === dayKey(now)) return undefined;
    this.shown[key] = dayKey(now);
    if (this.file) { try { writePrivateAtomic(this.file, JSON.stringify(this.shown)); } catch { /* reminded in memory only */ } }
    return text;
  }
}
