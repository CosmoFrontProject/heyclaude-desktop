import fs from "node:fs";
import path from "node:path";
import type { SubscriptionUsage } from "../protocol.js";

/**
 * Usage log: one JSON line per SDK `result` (each Claude Code turn, including the separate turns of queued messages),
 * for debugging and for following usage over time. Files are `usage-YYYY-MM-DD.jsonl` (UTC day) next to the server
 * event log, owner-only (directory 0700, file 0600). A new day starts a new file; files older than the retention
 * (USAGE_LOG_RETENTION_DAYS, today included) are deleted when the day changes. A day's file stops growing at
 * USAGE_LOG_MAX_BYTES.
 *
 * Metadata only, like the event log (threat model L8): token counts, costs, durations, model IDs, the session ID's
 * first 8 hex digits, fixed codes and subscription window percentages. Never prompts, tool arguments, output or keys.
 * Every value is checked against a closed shape; a value that fails is written as "invalid".
 */

type ModelTotals = {
  inputTokens?: unknown; outputTokens?: unknown; cacheReadInputTokens?: unknown; cacheCreationInputTokens?: unknown;
  thinkingTokens?: unknown; webSearchRequests?: unknown; costUSD?: unknown;
};
type MainUsage = { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown };

export interface UsageRow {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thinkingTokens?: number; // already inside outputTokens
  webSearches?: number;
  costUsd?: number;
}

/** What one result used: per model and summed. `mainOnly`: per-model figures unknown, only the main loop's. */
export interface ResultUsage {
  total: UsageRow;
  models?: Record<string, UsageRow>;
  costUsd?: number; // this result's share of total_cost_usd; absent when unknown
  mainOnly?: true;
}

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
const usd = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
const KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "thinkingTokens", "webSearches", "costUsd"] as const;
type Key = (typeof KEYS)[number];
type Full = Record<Key, number>;

const row = (model: ModelTotals): Full => ({
  inputTokens: count(model.inputTokens), outputTokens: count(model.outputTokens),
  cacheReadTokens: count(model.cacheReadInputTokens), cacheWriteTokens: count(model.cacheCreationInputTokens),
  thinkingTokens: count(model.thinkingTokens), webSearches: count(model.webSearchRequests), costUsd: usd(model.costUSD),
});
const zero = (): Full => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, thinkingTokens: 0, webSearches: 0, costUsd: 0 });
const round6 = (value: number) => Math.round(value * 1e6) / 1e6;
/** The always-present token counts, plus the optional ones only when non-zero. */
const compact = (full: Full): UsageRow => ({
  inputTokens: full.inputTokens, outputTokens: full.outputTokens, cacheReadTokens: full.cacheReadTokens, cacheWriteTokens: full.cacheWriteTokens,
  ...(full.thinkingTokens ? { thinkingTokens: full.thinkingTokens } : {}),
  ...(full.webSearches ? { webSearches: full.webSearches } : {}),
  ...(full.costUsd ? { costUsd: round6(full.costUsd) } : {}),
});

/**
 * Per-result differences of `modelUsage` and `total_cost_usd`, which are running totals for the query() (see
 * TurnUsageMeter in usage.ts for the same rules): a resumed or forked session's first result continues from the saved
 * totals and cannot be split (main loop `usage` only, cost unknown); a total that went down (/clear) counts from zero.
 */
export class ResultUsageMeter {
  private base?: { models: Map<string, Full>; cost: number };
  constructor(resumed: boolean) { if (!resumed) this.base = { models: new Map(), cost: 0 }; }

  add(modelUsage: Record<string, ModelTotals> | undefined, mainUsage: MainUsage | undefined, totalCost: unknown): ResultUsage | undefined {
    if (!modelUsage || typeof modelUsage !== "object") return undefined;
    const now = new Map<string, Full>();
    for (const [name, model] of Object.entries(modelUsage)) if (model && typeof model === "object") now.set(name, row(model));
    const cost = usd(totalCost);
    const base = this.base;
    this.base = { models: now, cost };
    if (!base) {
      const total = compact({ ...zero(), inputTokens: count(mainUsage?.input_tokens), outputTokens: count(mainUsage?.output_tokens),
        cacheReadTokens: count(mainUsage?.cache_read_input_tokens), cacheWriteTokens: count(mainUsage?.cache_creation_input_tokens) });
      return { total, mainOnly: true };
    }
    const lower = cost < base.cost || [...base.models].some(([name, before]) => {
      const after = now.get(name);
      return !after || KEYS.some((key) => after[key] < before[key]);
    });
    const models: Record<string, UsageRow> = {};
    const sum = zero();
    for (const [name, after] of now) {
      const before = lower ? undefined : base.models.get(name);
      const delta = zero();
      for (const key of KEYS) delta[key] = after[key] - (before?.[key] ?? 0);
      if (KEYS.every((key) => delta[key] === 0)) continue;
      for (const key of KEYS) sum[key] += delta[key];
      models[name] = compact(delta);
    }
    const share = lower ? cost : cost - base.cost;
    const total = compact({ ...sum, costUsd: 0 });
    return { total, ...(Object.keys(models).length ? { models } : {}), costUsd: round6(share) };
  }
}

export interface UsageLogEntry {
  session: string; // first 8 hex digits of the session ID
  model?: string; // the main model Claude Code reported in system/init
  subtype: string; // SDK result subtype
  reason?: string; // turn failure code, when the turn failed
  status?: number; // upstream HTTP status of a failed turn
  interrupted?: boolean;
  turns?: number; // num_turns
  durationMs?: number;
  apiDurationMs?: number;
  usage?: ResultUsage;
  totalCostUsd?: number; // the running total_cost_usd the SDK reported
  quota?: SubscriptionUsage; // the latest subscription windows seen on this server (claude-login only)
}

type Json = string | number | boolean | Json[] | { [key: string]: Json };
const CODE = /^[a-z][a-z0-9_]{0,39}$/;
const MODEL = /^[A-Za-z0-9._:@/[\]+-]{1,120}$/;
const shaped = (pattern: RegExp, value: unknown): Json => typeof value === "string" && pattern.test(value) ? value : "invalid";
const integer = (value: unknown): Json => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : "invalid";
const money = (value: unknown): Json => typeof value === "number" && Number.isFinite(value) && value >= 0 ? round6(value) : "invalid";

function cleanRow(value: UsageRow): Json {
  const out: Record<string, Json> = {};
  for (const key of KEYS) if (value[key] !== undefined) out[key] = key === "costUsd" ? money(value[key]) : integer(value[key]);
  return out;
}

/** Window labels come from plan-usage.ts's fixed table; anything else is dropped. */
const QUOTA_LABEL = /^(5 小时|本周|Opus 本周|Sonnet 本周|Fable 本周)$/;
function cleanQuota(quota: SubscriptionUsage): Json | undefined {
  const out: Record<string, Json> = {};
  for (const window of quota.plan?.windows ?? []) {
    if (!QUOTA_LABEL.test(window.label)) continue;
    out[window.label] = typeof window.percent === "number" && Number.isFinite(window.percent) && window.percent >= 0 && window.percent <= 100
      ? window.percent : "invalid";
  }
  if (quota.rate?.status) out.status = shaped(/^(allowed|allowed_warning|rejected)$/, quota.rate.status);
  return Object.keys(out).length ? out : undefined;
}

export function usageLogLine(entry: UsageLogEntry, now: Date): string {
  const out: Record<string, Json> = { time: now.toISOString(), session: shaped(/^[0-9a-f]{8}$/, entry.session), subtype: shaped(CODE, entry.subtype) };
  if (entry.model !== undefined) out.model = shaped(MODEL, entry.model);
  if (entry.reason !== undefined) out.reason = shaped(CODE, entry.reason);
  if (entry.status !== undefined) out.status = Number.isInteger(entry.status) && entry.status >= 100 && entry.status <= 599 ? entry.status : "invalid";
  if (entry.interrupted) out.interrupted = true;
  if (entry.turns !== undefined) out.turns = integer(entry.turns);
  if (entry.durationMs !== undefined) out.durationMs = integer(Math.round(entry.durationMs));
  if (entry.apiDurationMs !== undefined) out.apiDurationMs = integer(Math.round(entry.apiDurationMs));
  const usage = entry.usage;
  if (usage) {
    Object.assign(out, cleanRow(usage.total) as Record<string, Json>);
    if (usage.costUsd !== undefined) out.costUsd = money(usage.costUsd);
    if (usage.mainOnly) out.mainOnly = true;
    if (usage.models) {
      const models: Record<string, Json> = {};
      for (const [name, value] of Object.entries(usage.models)) models[MODEL.test(name) ? name : "invalid"] = cleanRow(value);
      out.models = models;
    }
  }
  if (entry.totalCostUsd !== undefined) out.totalCostUsd = money(entry.totalCostUsd);
  const quota = entry.quota && cleanQuota(entry.quota);
  if (quota) out.quota = quota;
  return `${JSON.stringify(out)}\n`;
}

export const USAGE_LOG_MAX_BYTES = 16 * 1024 * 1024;
export const USAGE_LOG_RETENTION_DAYS = 30;
const DAY_FILE = /^usage-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export class UsageLog {
  private cleanedFor?: string;
  constructor(readonly dir: string, private readonly maxBytes = USAGE_LOG_MAX_BYTES, private readonly retentionDays = USAGE_LOG_RETENTION_DAYS) {}

  file(now: Date): string { return path.join(this.dir, `usage-${now.toISOString().slice(0, 10)}.jsonl`); }

  /**
   * Deletes day files before the retention window: with 30 days, today and the 29 days before it are kept. Runs once
   * per day (the first write of a new day, including the first after a start). Only names of the usage file shape are
   * touched; unlink removes a symbolic link itself, never its target.
   */
  private clean(now: Date): void {
    const today = now.toISOString().slice(0, 10);
    if (this.cleanedFor === today) return;
    this.cleanedFor = today;
    const oldest = new Date(Date.parse(`${today}T00:00:00Z`) - (this.retentionDays - 1) * 86_400_000).toISOString().slice(0, 10);
    for (const name of fs.readdirSync(this.dir)) {
      const day = DAY_FILE.exec(name)?.[1];
      if (!day || day >= oldest) continue;
      try { fs.unlinkSync(path.join(this.dir, name)); } catch { /* best effort; tried again tomorrow */ }
    }
  }

  /** Never throws: a full disk or a damaged log directory must not affect serving. */
  write(entry: UsageLogEntry, now = new Date()): void {
    try {
      const line = usageLogLine(entry, now);
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const info = fs.lstatSync(this.dir);
      if (!info.isDirectory() || info.isSymbolicLink()) return;
      fs.chmodSync(this.dir, 0o700);
      this.clean(now);
      const file = this.file(now);
      try {
        const current = fs.lstatSync(file);
        if (!current.isFile() || current.size + Buffer.byteLength(line) > this.maxBytes) return;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return; }
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
      try { fs.fchmodSync(fd, 0o600); fs.writeSync(fd, line); } finally { fs.closeSync(fd); }
    } catch { /* Logging is best effort. */ }
  }
}
