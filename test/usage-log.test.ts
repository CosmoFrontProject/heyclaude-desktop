import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ResultUsageMeter, UsageLog, usageLogLine } from "../src/server/usage-log.js";

const totals = (input: number, output: number, read: number, write: number, costUSD = 0) =>
  ({ inputTokens: input, outputTokens: output, cacheReadInputTokens: read, cacheCreationInputTokens: write, costUSD });

test("each result's usage is the per-model difference of the running totals", () => {
  const meter = new ResultUsageMeter(false);
  assert.deepEqual(meter.add({ opus: totals(100, 10, 500, 50, 0.02) }, undefined, 0.02), {
    total: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 500, cacheWriteTokens: 50 },
    models: { opus: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 500, cacheWriteTokens: 50, costUsd: 0.02 } },
    costUsd: 0.02,
  });
  // A subagent on a second model; the first model's unchanged row is left out.
  const second = meter.add({ opus: totals(100, 10, 500, 50, 0.02), haiku: { ...totals(10, 2, 0, 5, 0.001), thinkingTokens: 1 } }, undefined, 0.021);
  assert.deepEqual(second, {
    total: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 5, thinkingTokens: 1 },
    models: { haiku: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 5, thinkingTokens: 1, costUsd: 0.001 } },
    costUsd: 0.001,
  });
  // /clear: totals went down, so this result counts from zero.
  const cleared = meter.add({ opus: totals(30, 3, 0, 0, 0.004) }, undefined, 0.004);
  assert.deepEqual(cleared?.total, { inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(cleared?.costUsd, 0.004);
  assert.equal(meter.add(undefined, undefined, 1), undefined);
});

test("the first result after a resume has only the main loop's tokens and no cost", () => {
  const meter = new ResultUsageMeter(true);
  assert.deepEqual(meter.add({ opus: totals(9000, 900, 50_000, 3000, 4) }, { input_tokens: 20, output_tokens: 4, cache_read_input_tokens: 700, cache_creation_input_tokens: null }, 4), {
    total: { inputTokens: 20, outputTokens: 4, cacheReadTokens: 700, cacheWriteTokens: 0 }, mainOnly: true,
  });
  const next = meter.add({ opus: totals(9010, 905, 50_800, 3000, 4.01) }, undefined, 4.01);
  assert.deepEqual(next?.total, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 800, cacheWriteTokens: 0 });
  assert.equal(next?.costUsd, 0.01);
});

test("a log line keeps only shaped metadata", () => {
  const line = usageLogLine({
    session: "0123abcd", model: "claude-opus-5-5[1m]", subtype: "success", reason: "Not A Code", status: 503, interrupted: true,
    turns: 3, durationMs: 1234.4, apiDurationMs: 900,
    usage: { total: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }, costUsd: 0.1234567891,
      models: { "claude-opus-5-5[1m]": { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }, "bad model\nname": { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } } },
    totalCostUsd: 2,
    quota: { plan: { available: true, fetchedAt: 0, windows: [{ label: "5 小时", percent: 12.5 }, { label: "secret", percent: 1 }] }, rate: { status: "allowed" } },
  }, new Date("2026-12-06T01:02:03Z"));
  assert.ok(line.endsWith("\n"));
  assert.deepEqual(JSON.parse(line), {
    time: "2026-12-06T01:02:03.000Z", session: "0123abcd", subtype: "success", model: "claude-opus-5-5[1m]", reason: "invalid", status: 503,
    interrupted: true, turns: 3, durationMs: 1234, apiDurationMs: 900, inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4,
    costUsd: 0.123457, models: { "claude-opus-5-5[1m]": { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 }, invalid: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } },
    totalCostUsd: 2, quota: { "5 小时": 12.5, status: "allowed" },
  });
});

const entry = { session: "0123abcd", subtype: "success", usage: { total: { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 } } };

test("the log writes daily owner-only files, stops at its cap and never throws", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-usage-log-"));
  try {
    const dir = path.join(root, "logs");
    const log = new UsageLog(dir, 400);
    log.write(entry, new Date("2026-11-30T23:59:59Z"));
    log.write(entry, new Date("2026-12-01T00:00:00Z"));
    const nov = path.join(dir, "usage-2026-11-30.jsonl"), dec = path.join(dir, "usage-2026-12-01.jsonl");
    assert.equal((await readFile(nov, "utf8")).trim().split("\n").length, 1);
    assert.equal((await stat(nov)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    for (let i = 0; i < 10; i++) log.write(entry, new Date("2026-12-01T12:00:00Z"));
    const lines = (await readFile(dec, "utf8")).trim().split("\n");
    assert.ok(lines.length >= 2 && lines.length < 11, `capped at 400 bytes: ${lines.length} lines`);
    assert.ok((await stat(dec)).size <= 400);
    // A symlinked day file is not followed.
    const target = path.join(root, "target");
    await writeFile(target, "");
    await symlink(target, path.join(dir, "usage-2026-12-02.jsonl"));
    log.write(entry, new Date("2026-12-02T00:00:00Z"));
    assert.equal(await readFile(target, "utf8"), "");
    // A directory where the log directory should be a file's parent: no throw.
    await mkdir(path.join(root, "blocked"));
    await writeFile(path.join(root, "blocked", "file"), "");
    new UsageLog(path.join(root, "blocked", "file", "logs")).write(entry);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("day files older than the retention are deleted once per day; other files and link targets are left alone", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-usage-retention-"));
  try {
    const dir = path.join(root, "logs");
    await mkdir(dir, { recursive: true });
    for (const day of ["2026-11-06", "2026-11-07", "2026-11-08", "2026-12-05"]) await writeFile(path.join(dir, `usage-${day}.jsonl`), "{}\n");
    for (const other of ["server-events.log", "usage-2026-10.jsonl", "usage-2026-01-01.jsonl.bak"]) await writeFile(path.join(dir, other), "x");
    const target = path.join(root, "kept-target");
    await writeFile(target, "keep");
    await symlink(target, path.join(dir, "usage-2026-10-01.jsonl"));
    const log = new UsageLog(dir);
    // 30 days with today 2026-12-06: 2026-11-07 is the oldest day kept.
    log.write(entry, new Date("2026-12-06T08:00:00Z"));
    const names = async () => (await readdir(dir)).sort();
    assert.deepEqual(await names(), ["server-events.log", "usage-2026-01-01.jsonl.bak", "usage-2026-10.jsonl", "usage-2026-11-07.jsonl",
      "usage-2026-11-08.jsonl", "usage-2026-12-05.jsonl", "usage-2026-12-06.jsonl"]);
    assert.equal(await readFile(target, "utf8"), "keep");
    // Not again the same day: a file that appears later today stays until tomorrow's first write.
    await writeFile(path.join(dir, "usage-2026-11-01.jsonl"), "{}\n");
    log.write(entry, new Date("2026-12-06T20:00:00Z"));
    assert.ok((await names()).includes("usage-2026-11-01.jsonl"));
    log.write(entry, new Date("2026-12-07T00:00:01Z"));
    assert.deepEqual((await names()).filter((n) => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n)),
      ["usage-2026-11-08.jsonl", "usage-2026-12-05.jsonl", "usage-2026-12-06.jsonl", "usage-2026-12-07.jsonl"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
