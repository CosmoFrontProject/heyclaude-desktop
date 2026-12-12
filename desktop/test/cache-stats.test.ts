import { test } from "node:test";
import assert from "node:assert/strict";
import type { ChatItem } from "../src/shared/types";
import { baseInputPrice, cacheExpiryText, cacheStats, cacheTtlMs } from "../src/renderer/src/cache-stats";

type Turn = Extract<ChatItem, { kind: "turn" }>;
const short = 300_000, long = 3_600_000;
const usage = { inputTokens: 1_000, outputTokens: 1_000, cacheReadTokens: 20_000, cacheWriteTokens: 10_000 };
const turn: Turn = { kind: "turn", id: "priced", subtype: "success", contextBefore: 20_000, idleMs: short, costUsd: 0.205, usage };

test("cache life and base input price use the authentication mode and this turn's mix of tokens", () => {
  assert.equal(cacheTtlMs("api-key"), short);
  for (const mode of ["claude-login", "unknown", undefined]) assert.equal(cacheTtlMs(mode), long);
  assert.ok(Math.abs(baseInputPrice(turn, short)! - 0.00001) < 1e-12);
  assert.ok(Math.abs(baseInputPrice({ ...turn, costUsd: 0.28 }, long)! - 0.00001) < 1e-12);
  assert.equal(baseInputPrice({ ...turn, costUsd: 0 }, long), 0);
  for (const patch of [{ costUnknown: true }, { costUsd: undefined }, { usage: undefined },
    { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }]) {
    assert.equal(baseInputPrice({ ...turn, ...patch }, short), undefined);
  }
});

test("losses count full prior context at the inclusive thresholds and only price known costs", () => {
  const missing: Turn = { ...turn, id: "unknown", costUnknown: true, idleMs: short - 1 };
  const stats = cacheStats([turn, missing], short);
  assert.equal(stats.losses.get(turn.id)?.label, "丢缓存 · 距上一轮 5 分钟");
  assert.match(stats.losses.get(turn.id)!.title, /重写约 2 万 token · 约多花 \$0\.23/);
  assert.equal(stats.losses.get(missing.id)?.label, "丢缓存");
  assert.equal(stats.losses.get(missing.id)?.title, "缓存失效 · 重写约 2 万 token");
  assert.equal(stats.rewritten, 40_000);
  assert.ok(Math.abs(stats.extraUsd! - 0.23) < 1e-12);
  assert.equal(stats.summary, "丢缓存 2 次 · 重写约 4 万 token · 约多花 $0.23（仅含可估价的 1 次）");
  assert.equal(stats.latestPrice, baseInputPrice(turn, short));
  assert.equal(stats.lastTurn, missing);
  assert.equal(cacheStats([missing], short).extraUsd, undefined);
  assert.doesNotMatch(cacheStats([{ ...turn, costUsd: undefined }], long).summary, /\$/);
  const hourly = cacheStats([{ ...turn, idleMs: long, costUsd: 0.28 }], long);
  assert.equal(hourly.summary, "丢缓存 1 次 · 重写约 2 万 token · 约多花 $0.38");
});

test("old rows, small contexts, small writes and compactions between or during turns are excluded", () => {
  const user: ChatItem = { kind: "user", id: "u", text: "继续" };
  const divider: ChatItem = { kind: "compaction", id: "c", state: "done" };
  const old: Turn = { kind: "turn", id: "old", subtype: "success", usage };
  const small = { ...turn, contextBefore: 19_999 };
  const lowWrite = { ...turn, usage: { ...usage, cacheWriteTokens: 9_999 } };
  for (const items of [[old], [small], [lowWrite], [old, divider, user, turn], [old, user, divider, turn]]) {
    assert.equal(cacheStats(items, short).summary, "没有丢缓存");
  }
  assert.equal(cacheStats([divider, old, user, turn], short).losses.size, 1);
});

test("expiry visibility, rounded countdown, full rewrite price, and expiry at the exact TTL", () => {
  const input = { now: 50 * 60_000, lastTurnAt: 0, tokens: 50_000, ttl: long, price: 0.00001, live: true, status: "ready" as const, dismissed: false };
  assert.equal(cacheExpiryText(input), "缓存约 10 分钟后过期。过期后发下一条消息要重新写入约 5 万 token（约 $1.00）。");
  for (const patch of [{ now: input.now - 1 }, { tokens: 49_999 }, { tokens: undefined }, { lastTurnAt: undefined }, { live: false },
    { archive: true }, { dismissed: true }, { status: "busy" as const }, { status: "reconnecting" as const }, { status: "closed" as const }]) {
    assert.equal(cacheExpiryText({ ...input, ...patch }), undefined);
  }
  assert.equal(cacheExpiryText({ ...input, ttl: short, now: 209_999 }), undefined);
  assert.match(cacheExpiryText({ ...input, ttl: short, now: 210_000 })!, /约 2 分钟后过期.*约 \$0\.63/);
  assert.match(cacheExpiryText({ ...input, ttl: short, now: short - 1 })!, /约 1 分钟后过期/);
  for (const now of [short, short + 60_000]) {
    assert.equal(cacheExpiryText({ ...input, ttl: short, now, price: undefined }), "缓存已过期：下一条消息要重新写入约 5 万 token。");
  }
});

test("a turn's own new content is not counted as a lost cache; the gap reads as time before the turn", () => {
  // A long turn that read a lot: 90k new tokens written, but the 100k before it were read from the cache.
  const busy: Turn = { kind: "turn", id: "busy", subtype: "success", contextBefore: 100_000, idleMs: 1_000, costUsd: 1, usage: { inputTokens: 10, outputTokens: 500, cacheReadTokens: 2_000_000, cacheWriteTokens: 90_000 } };
  const next: Turn = { kind: "turn", id: "next", subtype: "success", contextBefore: 190_000, idleMs: 1_000, costUsd: 0.1, usage: { inputTokens: 10, outputTokens: 10, cacheReadTokens: 190_000, cacheWriteTokens: 500 } };
  assert.equal(cacheStats([busy, next], short).losses.size, 0);
  // Without knowing the growth (the last turn, nothing passed in) the old rule applies.
  assert.equal(cacheStats([busy], short).losses.size, 1);
  assert.equal(cacheStats([busy], short, 190_000).losses.size, 0);
  // 2026-12-01, the case that was reported: 191.8 minutes away, 482,797 before, 635,025 written, 647,478 after.
  const away: Turn = { kind: "turn", id: "away", subtype: "success", contextBefore: 482_797, idleMs: 191.8 * 60_000, costUsd: 30, usage: { inputTokens: 152, outputTokens: 92_619, cacheReadTokens: 41_580_721, cacheWriteTokens: 635_025 } };
  const then: Turn = { ...next, id: "then", contextBefore: 647_478 };
  const loss = cacheStats([away, then], long).losses.get("away");
  assert.equal(loss?.label, "丢缓存 · 距上一轮 3 小时 11 分");
  assert.match(loss!.title, /^这一轮开始前已经 3 小时 11 分没有对话，缓存过期了 · 重写约 48\.3 万 token/);
});
