// Subscription usage from what Claude Code already reports after each model response (`rate_limit_event`, read from
// the anthropic-ratelimit-unified-* response headers). No extra request: the setup-token OAuth token has only the
// user:inference scope, so the experimental usage endpoint is not available to it. Only display fields are kept;
// the frame is the same `subscription_usage` shape older clients already understand.
import type { PlanUsage, QuotaWindow, RateNotice, SubscriptionUsage } from "../protocol.js";

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const amount = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
const STATUSES = ["allowed", "allowed_warning", "rejected"] as const;
const status = (v: unknown) => STATUSES.find(s => s === v);
/** Epoch seconds → milliseconds; anything that is not a plausible time is dropped. */
const time = (v: unknown) => { const s = amount(v); return s !== undefined && s < 1e11 ? s * 1000 : undefined; };

/** Windows in display order. Keys this version does not know are skipped rather than guessed at. */
const WINDOWS: [key: string, label: string][] = [
  ["five_hour", "5 小时"], ["seven_day", "本周"], ["seven_day_opus", "Opus 本周"], ["seven_day_sonnet", "Sonnet 本周"],
  // Claude Code's "overage-included models" weekly bucket. On 2026-11-19 only Fable 5.2 responses carried it (Haiku,
  // Sonnet and Opus 5.5 did not), so it is labelled for Fable.
  ["seven_day_overage_included", "Fable 本周"],
];

export function rateNotice(info: unknown): RateNotice | undefined {
  const { status: value, resetsAt } = object(info);
  const s = status(value);
  if (!s) return undefined;
  const at = time(resetsAt);
  return { status: s, ...(at !== undefined ? { resetsAt: at } : {}) };
}

/**
 * The usage to show after one `rate_limit_event`. `utilization` is the fraction of the window used (usually 0–1, above
 * 1 past a cap); shown as a percentage capped at 100. Every event carries every window the account has, so the result
 * replaces the previous one. Undefined when the event has neither a status nor a window.
 */
export function usageFromRateLimit(info: unknown, now = Date.now()): SubscriptionUsage | undefined {
  const rate = rateNotice(info);
  const windows: QuotaWindow[] = [];
  const unified = object(object(info).unifiedWindows);
  for (const [key, label] of WINDOWS) {
    const row = object(unified[key]);
    const used = amount(row.utilization);
    if (used === undefined) continue;
    const at = time(row.resetsAt);
    windows.push({ label, percent: Math.min(100, Math.round(used * 1000) / 10), ...(at !== undefined ? { resetsAt: at } : {}) });
  }
  const plan: PlanUsage | undefined = windows.length ? { available: true, fetchedAt: now, windows } : undefined;
  if (!rate && !plan) return undefined;
  return { ...(plan ? { plan } : {}), ...(rate ? { rate } : {}) };
}

/**
 * Combine a new observation with the previous one. A response only carries the windows that apply to its model (an
 * Opus reply has no Fable window), so windows missing from the new one keep their last value until they reset.
 */
export function mergeUsage(previous: SubscriptionUsage | undefined, next: SubscriptionUsage, now = Date.now()): SubscriptionUsage {
  const kept = (previous?.plan?.windows ?? []).filter(w => w.resetsAt !== undefined && w.resetsAt > now
    && !next.plan?.windows.some(n => n.label === w.label));
  if (!kept.length) return next;
  const order = (w: QuotaWindow) => { const i = WINDOWS.findIndex(([, label]) => label === w.label); return i < 0 ? WINDOWS.length : i; };
  const windows = [...(next.plan?.windows ?? []), ...kept].sort((a, b) => order(a) - order(b));
  return { ...next, plan: { available: true, fetchedAt: next.plan?.fetchedAt ?? now, windows } };
}
