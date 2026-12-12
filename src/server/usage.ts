// Issue #18: per-turn tokens and context usage, derived from what the Agent SDK reports. Display data only.
import type { TurnUsage } from "../protocol.js";

type ModelTotals = { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number };
type MainUsage = { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };

const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
const totals = (usage: Record<string, ModelTotals> | undefined) => {
  const sum = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  for (const model of Object.values(usage ?? {})) {
    if (!model || typeof model !== "object") continue;
    sum.inputTokens += count(model.inputTokens);
    sum.outputTokens += count(model.outputTokens);
    sum.cacheReadTokens += count(model.cacheReadInputTokens);
    sum.cacheWriteTokens += count(model.cacheCreationInputTokens);
  }
  return sum;
};

/**
 * `modelUsage` on a result is the running total of this query() (all models, subagents, compaction). The query lives
 * as long as the session, so a turn is the difference from the previous result. A resumed transcript starts from the
 * totals it saved, so its first result cannot be split; then only the main loop's own `usage` is known (mainOnly).
 * A total that went down (Claude Code's /clear resets it) counts from zero.
 */
export class TurnUsageMeter {
  private base?: ReturnType<typeof totals>;
  private pending?: TurnUsage;
  constructor(resumed: boolean) { if (!resumed) this.base = totals({}); }

  /** One result; several results can belong to one client turn (queued messages), so they add up until take(). */
  add(modelUsage: Record<string, ModelTotals> | undefined, mainUsage: MainUsage | undefined) {
    if (!modelUsage || typeof modelUsage !== "object") return;
    const now = totals(modelUsage);
    let turn: TurnUsage;
    if (this.base) {
      const base = this.base;
      const lower = (Object.keys(now) as Array<keyof typeof now>).some((key) => now[key] < base[key]);
      const from = lower ? totals({}) : base;
      turn = { inputTokens: now.inputTokens - from.inputTokens, outputTokens: now.outputTokens - from.outputTokens,
        cacheReadTokens: now.cacheReadTokens - from.cacheReadTokens, cacheWriteTokens: now.cacheWriteTokens - from.cacheWriteTokens };
    } else {
      turn = { inputTokens: count(mainUsage?.input_tokens), outputTokens: count(mainUsage?.output_tokens),
        cacheReadTokens: count(mainUsage?.cache_read_input_tokens), cacheWriteTokens: count(mainUsage?.cache_creation_input_tokens), mainOnly: true };
    }
    this.base = now;
    const pending = this.pending;
    this.pending = !pending ? turn : {
      inputTokens: pending.inputTokens + turn.inputTokens, outputTokens: pending.outputTokens + turn.outputTokens,
      cacheReadTokens: pending.cacheReadTokens + turn.cacheReadTokens, cacheWriteTokens: pending.cacheWriteTokens + turn.cacheWriteTokens,
      ...(pending.mainOnly || turn.mainOnly ? { mainOnly: true } : {}),
    };
  }

  take(): TurnUsage | undefined { const out = this.pending; this.pending = undefined; return out; }
}

/**
 * Issue #63: `total_cost_usd` shares modelUsage's lifecycle: a running total for this query(), continued from the
 * transcript's saved total after a resume or fork (so that first result cannot be split: unknown), and reset by /clear
 * (a total that went down counts from zero). The client used to take the difference itself, from zero after a resume,
 * which counted the earlier runs again.
 */
export class TurnCostMeter {
  private base?: number;
  /** null: some result in this client turn has an unknown share. */
  private pending?: number | null;
  constructor(resumed: boolean) { if (!resumed) this.base = 0; }

  add(total: unknown) {
    if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return;
    const turn = this.base === undefined ? null : total < this.base ? total : total - this.base;
    this.base = total;
    this.pending = this.pending === undefined ? turn : this.pending === null || turn === null ? null : this.pending + turn;
  }

  /** This client turn's cost; undefined when unknown or not reported. */
  take(): number | undefined { const out = this.pending; this.pending = undefined; return out ?? undefined; }
}

type ContextResponse = { totalTokens?: unknown; maxTokens?: unknown; categories?: unknown };
/** The parts of getContextUsage() the client shows. autoCompactTokens = window minus the auto-compact reserve. */
export function contextSummary(response: ContextResponse): { usedTokens: number; maxTokens: number; autoCompactTokens?: number } | undefined {
  const used = count(response?.totalTokens);
  const max = count(response?.maxTokens);
  if (!max) return undefined;
  const categories = Array.isArray(response.categories) ? response.categories as Array<{ id?: unknown; kind?: unknown; tokens?: unknown }> : [];
  const reserve = categories.find((c) => c?.id === "autocompact_buffer");
  const autoCompact = reserve ? max - count(reserve.tokens) : undefined;
  return { usedTokens: used, maxTokens: max, ...(autoCompact !== undefined && autoCompact > 0 && autoCompact < max ? { autoCompactTokens: autoCompact } : {}) };
}
