import { test } from "node:test";
import assert from "node:assert/strict";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { clientAccepts, type ServerMsg } from "../src/protocol.js";
import { contextSummary, TurnUsageMeter } from "../src/server/usage.js";
import { AgentMessages, displayToolName, TOOL_PROGRESS_INTERVAL_MS } from "../src/server/subagents.js";

const totals = (input: number, output: number, read: number, write: number) =>
  ({ inputTokens: input, outputTokens: output, cacheReadInputTokens: read, cacheCreationInputTokens: write });

test("turn tokens are the difference between cumulative results, summed over models and queued results", () => {
  const meter = new TurnUsageMeter(false);
  meter.add({ a: totals(100, 10, 500, 50) }, undefined);
  assert.deepEqual(meter.take(), { inputTokens: 100, outputTokens: 10, cacheReadTokens: 500, cacheWriteTokens: 50 });
  // Two results before one client turn_end (a queued message), and a second model (a subagent or compaction).
  meter.add({ a: totals(150, 20, 900, 50) }, undefined);
  meter.add({ a: totals(150, 20, 900, 50), b: totals(10, 2, 0, 5) }, undefined);
  assert.deepEqual(meter.take(), { inputTokens: 60, outputTokens: 12, cacheReadTokens: 400, cacheWriteTokens: 5 });
  assert.equal(meter.take(), undefined);
  // A total that went down (Claude Code's /clear) counts from zero.
  meter.add({ a: totals(30, 3, 0, 0) }, undefined);
  assert.deepEqual(meter.take(), { inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 });
});

test("the first result after a transcript resume reports only the main loop, then differences again", () => {
  const meter = new TurnUsageMeter(true);
  meter.add({ a: totals(9000, 900, 50_000, 3000) }, { input_tokens: 20, output_tokens: 4, cache_read_input_tokens: 700, cache_creation_input_tokens: null });
  assert.deepEqual(meter.take(), { inputTokens: 20, outputTokens: 4, cacheReadTokens: 700, cacheWriteTokens: 0, mainOnly: true });
  meter.add({ a: totals(9010, 905, 50_800, 3000) }, undefined);
  assert.deepEqual(meter.take(), { inputTokens: 10, outputTokens: 5, cacheReadTokens: 800, cacheWriteTokens: 0 });
  // No modelUsage at all (a zeroed startup failure): nothing to report.
  meter.add(undefined, undefined);
  assert.equal(meter.take(), undefined);
});

test("context summary takes the window and the auto-compact reserve, and refuses nonsense", () => {
  assert.deepEqual(contextSummary({ totalTokens: 1200, maxTokens: 200_000, categories: [
    { id: "messages", kind: "used", tokens: 1200 }, { id: "autocompact_buffer", kind: "buffer", tokens: 33_000 }] }),
  { usedTokens: 1200, maxTokens: 200_000, autoCompactTokens: 167_000 });
  assert.deepEqual(contextSummary({ totalTokens: 10, maxTokens: 100, categories: [] }), { usedTokens: 10, maxTokens: 100 });
  assert.equal(contextSummary({ totalTokens: 10, maxTokens: 0 }), undefined);
  assert.equal(contextSummary({ totalTokens: "x", maxTokens: "y" }), undefined);
});

const stream = (event: unknown, parent: string | null = null) => ({ type: "stream_event", parent_tool_use_id: parent, event }) as SDKMessage;

test("streamed tool input is counted, throttled and never parsed; thinking deltas pass through", () => {
  const out: ServerMsg[] = [];
  let now = 0;
  const messages = new AgentMessages((m) => out.push(m), () => now);
  messages.accept(stream({ type: "message_start", message: {} }));
  messages.accept(stream({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }));
  messages.accept(stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "想一想" } }));
  messages.accept(stream({ type: "content_block_stop", index: 0 }));
  messages.accept(stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__local__write_file", input: {} } }));
  messages.accept(stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"a.txt",' } }));
  now += TOOL_PROGRESS_INTERVAL_MS;
  messages.accept(stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"content":"' } }));
  messages.accept(stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "not json at all" } }));
  messages.accept(stream({ type: "content_block_stop", index: 1 }));
  // A delta for a block that ended, or one never announced, is ignored.
  now += TOOL_PROGRESS_INTERVAL_MS;
  messages.accept(stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "xx" } }));
  // A subagent's tool input is reported with its parent; its thinking is not.
  messages.accept(stream({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_2", name: "WebSearch", input: {} } }, "toolu_agent"));
  messages.accept(stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "子任务" } }, "toolu_agent"));
  assert.deepEqual(out, [
    { type: "thinking_delta", text: "想一想" },
    { type: "tool_progress", id: "toolu_1", name: "write_file", chars: 0 },
    { type: "tool_progress", id: "toolu_1", name: "write_file", chars: 27 },
    { type: "tool_progress", id: "toolu_2", name: "web_search", chars: 0, parentId: "toolu_agent" },
  ]);
  assert.equal(displayToolName("Agent"), "agent");
  assert.equal(displayToolName("SomethingNew"), "SomethingNew");
});

test("new display messages reach only clients that declared them", () => {
  for (const type of ["context_usage", "compaction", "tool_progress", "thinking_delta", "model_state"] as const) {
    assert.equal(clientAccepts(undefined, type), false, type);
    assert.equal(clientAccepts({}, type), false, type);
  }
  assert.equal(clientAccepts({ contextUsage: true }, "context_usage"), true);
  assert.equal(clientAccepts({ thinking: true }, "thinking_delta"), true);
  assert.equal(clientAccepts(undefined, "turn_end"), true);
  assert.equal(clientAccepts(undefined, "cancel"), false);
});

import { clientAccepts } from "../src/protocol.js";
import { mergeUsage, rateNotice, usageFromRateLimit } from "../src/server/plan-usage.js";
import { parseServerMsg } from "../src/wire.js";

test("subscription usage comes from rate_limit_event windows, in the frame older clients understand", () => {
  // The shape Claude Code 2.1.322 emitted for a setup-token session on a real server (2026-11-19), plus edge values.
  const info = { status: "allowed_warning", resetsAt: 1795093200, rateLimitType: "five_hour", overageStatus: "rejected",
    overageDisabledReason: "org_level_disabled", isUsingOverage: false, unifiedWindows: {
      five_hour: { utilization: 0.873, resetsAt: 1795093200, status: "allowed_warning" },
      seven_day: { utilization: 1.4, resetsAt: 1795662000, status: "rejected" },
      seven_day_sonnet: { utilization: -1 }, some_future_window: { utilization: 0.5 } } };
  const usage = usageFromRateLimit(info, 123);
  assert.deepEqual(usage, { plan: { available: true, fetchedAt: 123, windows: [
    { label: "5 小时", percent: 87.3, resetsAt: 1795093200000 }, { label: "本周", percent: 100, resetsAt: 1795662000000 }] },
    rate: { status: "allowed_warning", resetsAt: 1795093200000 } });
  assert.equal(parseServerMsg(JSON.stringify({ type: "subscription_usage", usage })).ok, true);
  assert.equal(clientAccepts({}, "subscription_usage"), false);
  assert.equal(clientAccepts({ subscriptionUsage: true }, "subscription_usage"), true);
});

test("rate_limit_event without usable fields gives no usage", () => {
  for (const info of [undefined, null, {}, { status: "unexpected" }, { unifiedWindows: { five_hour: { utilization: NaN } } }])
    assert.equal(usageFromRateLimit(info), undefined);
  assert.deepEqual(usageFromRateLimit({ status: "rejected" }), { rate: { status: "rejected" } });
  assert.deepEqual(rateNotice({ status: "allowed", resetsAt: 1e12 }), { status: "allowed" }, "milliseconds or nonsense are dropped");
});

test("a window missing from a later response keeps its last value until it resets", () => {
  const fable = usageFromRateLimit({ status: "allowed", unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: 2000 },
    seven_day: { utilization: 0.2, resetsAt: 3000 }, seven_day_overage_included: { utilization: 0.3, resetsAt: 3000 } } }, 1)!;
  assert.deepEqual(fable.plan!.windows.map(w => w.label), ["5 小时", "本周", "Fable 本周"]);
  const opus = usageFromRateLimit({ status: "allowed", unifiedWindows: { five_hour: { utilization: 0.15, resetsAt: 2000 },
    seven_day: { utilization: 0.25, resetsAt: 3000 } } }, 2)!;
  const merged = mergeUsage(fable, opus, 1000 * 1000);
  assert.deepEqual(merged.plan!.windows.map(w => [w.label, w.percent]), [["5 小时", 15], ["本周", 25], ["Fable 本周", 30]]);
  assert.deepEqual(mergeUsage(fable, opus, 3000 * 1000).plan!.windows.map(w => w.label), ["5 小时", "本周"], "dropped once it has reset");
  assert.equal(parseServerMsg(JSON.stringify({ type: "subscription_usage", usage: merged })).ok, true);
});

import { cleanCommands } from "../src/protocol.js";
test("commands: only well-formed names and short texts are shown; the frame needs the client's flag", () => {
  const list = cleanCommands([
    { name: "compact", description: "Free up context", argumentHint: "<instructions>", aliases: ["c", "bad alias"] },
    { name: "compact", description: "duplicate" }, { name: "../etc", description: "bad name" }, { name: 3 }, null,
    { name: "x".repeat(65) }, { name: "review", description: "a\nb\u0007c" + "y".repeat(400) },
  ]);
  assert.deepEqual(list.map(c => c.name), ["compact", "review"]);
  assert.deepEqual(list[0].aliases, ["c"]);
  assert.ok(list[1].description!.length <= 300 && !/[\n\u0007]/.test(list[1].description!));
  assert.equal(cleanCommands(Array.from({ length: 300 }, (_, i) => ({ name: `c${i}` }))).length, 200);
  assert.deepEqual(cleanCommands("not a list"), []);
  assert.equal(clientAccepts({}, "commands"), false);
  assert.equal(clientAccepts({ commands: true }, "commands"), true);
});

import { TurnCostMeter } from "../src/server/usage.js";
test("issue #63: a turn's cost is the running total's difference, unknown after a resume, from zero after /clear", () => {
  const fresh = new TurnCostMeter(false);
  fresh.add(0.5); assert.equal(fresh.take(), 0.5);
  fresh.add(0.75); assert.equal(fresh.take(), 0.25);
  // Several results in one client turn (queued messages) add up.
  fresh.add(1); fresh.add(1.5); assert.equal(fresh.take(), 0.75);
  // /clear resets the total: what the result carries is all new.
  fresh.add(0.2); assert.equal(fresh.take(), 0.2);
  assert.equal(fresh.take(), undefined);
  const resumed = new TurnCostMeter(true);
  resumed.add(3.0); assert.equal(resumed.take(), undefined, "the first total after a resume includes earlier runs");
  resumed.add(3.25); assert.equal(resumed.take(), 0.25);
  resumed.add(undefined); resumed.add(Number.NaN); assert.equal(resumed.take(), undefined);
});
