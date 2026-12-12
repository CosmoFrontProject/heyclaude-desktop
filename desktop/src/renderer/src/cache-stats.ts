import type { ChatItem, SessionView } from "../../shared/types";

type Turn = Extract<ChatItem, { kind: "turn" }>;
const MINUTE = 60_000;

export function cacheTtlMs(authMode?: string): number {
  return (authMode === "api-key" ? 5 : 60) * MINUTE;
}

const writeWeight = (ttl: number) => ttl === 5 * MINUTE ? 1.25 : 2;
const tokensText = (tokens: number) => `${Number((tokens / 10_000).toFixed(1))} 万 token`;
const dollars = (usd: number) => `$${usd.toFixed(usd > 0 && usd < 0.01 ? 4 : 2)}`;

export function baseInputPrice(turn: Turn, ttl: number): number | undefined {
  if (!turn.usage || turn.costUnknown || turn.costUsd == null || !Number.isFinite(turn.costUsd) || turn.costUsd < 0) return;
  const u = turn.usage;
  const weighted = u.inputTokens + 5 * u.outputTokens + 0.1 * u.cacheReadTokens + writeWeight(ttl) * u.cacheWriteTokens;
  if (weighted > 0 && Number.isFinite(weighted)) return turn.costUsd / weighted;
}

/** "8 分钟", "3 小时 11 分": how long there was no conversation before a turn. */
export function gapText(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 60) return `${minutes} 分钟`;
  const h = Math.floor(minutes / 60), m = minutes % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

/**
 * Turns that rewrote the cache of the conversation before them. A turn writes its own new content to the cache too, so
 * that part (its context growth: the next turn's context before it, or currentContext for the last turn) is taken off
 * the turn's cache writes first; what is left is the old context written again. Unknown growth counts all writes.
 */
export function cacheStats(items: readonly ChatItem[], ttl: number, currentContext?: number) {
  const losses = new Map<string, { label: string; title: string }>();
  let rewritten = 0, extraUsd = 0, priced = 0;
  let compacted = false, lastTurn: Turn | undefined, latestPrice: number | undefined;
  // The context after each turn: the next turn's context before it, unless a compaction came between.
  const after = new Map<string, number | undefined>();
  let previous: Turn | undefined, compactedSince = false;
  for (const item of items) {
    if (item.kind === "compaction") compactedSince = true;
    if (item.kind !== "turn") continue;
    if (previous) after.set(previous.id, compactedSince ? undefined : item.contextBefore);
    previous = item;
    compactedSince = false;
  }
  if (previous && !compactedSince) after.set(previous.id, currentContext);
  for (const item of items) {
    if (item.kind === "compaction") compacted = true;
    if (item.kind !== "turn") continue;
    lastTurn = item;
    const price = baseInputPrice(item, ttl);
    if (price !== undefined) latestPrice = price;
    const before = item.contextBefore;
    const end = after.get(item.id);
    const growth = before != null && end != null ? Math.max(0, end - before) : 0;
    if (!compacted && before != null && before >= 20_000 && item.usage && item.usage.cacheWriteTokens - growth >= 0.5 * before) {
      const extra = price === undefined ? undefined : before * price * (writeWeight(ttl) - 0.1);
      const gap = item.idleMs !== undefined && item.idleMs >= ttl ? gapText(item.idleMs) : undefined;
      const label = gap === undefined ? "丢缓存" : `丢缓存 · 距上一轮 ${gap}`;
      const cost = `重写约 ${tokensText(before)}${extra === undefined ? "" : " · 约多花 " + dollars(extra)}`;
      losses.set(item.id, { label, title: gap === undefined ? `缓存失效 · ${cost}` : `这一轮开始前已经 ${gap}没有对话，缓存过期了 · ${cost}` });
      rewritten += before;
      if (extra !== undefined) { extraUsd += extra; priced++; }
    }
    compacted = false;
  }
  const count = losses.size;
  const amount = priced ? ` · 约多花 ${dollars(extraUsd)}${priced < count ? `（仅含可估价的 ${priced} 次）` : ""}` : "";
  const summary = count ? `丢缓存 ${count} 次 · 重写约 ${tokensText(rewritten)}${amount}` : "没有丢缓存";
  return { losses, rewritten, extraUsd: priced ? extraUsd : undefined, summary, latestPrice, lastTurn };
}

interface ExpiryInput {
  now: number; lastTurnAt?: number; tokens?: number; ttl: number; price?: number;
  live: boolean; archive?: boolean; status: SessionView["status"]; dismissed: boolean;
}

export function cacheExpiryText({ now, lastTurnAt, tokens, ttl, price, live, archive, status, dismissed }: ExpiryInput): string | undefined {
  if (!live || archive || status !== "ready" || dismissed || lastTurnAt == null || tokens == null || tokens < 50_000) return;
  const remaining = ttl - (now - lastTurnAt);
  if (remaining > (ttl === 5 * MINUTE ? 1.5 : 10) * MINUTE) return;
  const prefix = remaining > 0 ? `缓存约 ${Math.ceil(remaining / MINUTE)} 分钟后过期。过期后发下一条消息` : "缓存已过期：下一条消息";
  const amount = price === undefined ? "" : `（约 ${dollars(tokens * price * writeWeight(ttl))}）`;
  return `${prefix}要重新写入约 ${tokensText(tokens)}${amount}。`;
}
