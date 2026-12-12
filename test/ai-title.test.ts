import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { latestAiTitle } from "../src/server/ai-title.js";
import { cleanSessionTitle } from "../src/protocol.js";

const line = (o: unknown) => JSON.stringify(o) + "\n";

test("the newest ai-title in Claude Code's transcript is the conversation's title", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "heyclaude-ai-title-"));
  try {
    const file = path.join(dir, "s.jsonl");
    writeFileSync(file, line({ type: "user", message: { content: "ai-title in a message is not a title" } })
      + line({ type: "ai-title", aiTitle: "第一个", sessionId: "s" }) + line({ type: "assistant" })
      + line({ type: "ai-title", aiTitle: "  更新后的\n标题 ", sessionId: "s" }) + line({ type: "ai-title", aiTitle: "" }) + '{"type":"ai-title","aiTi');
    assert.equal(latestAiTitle(file), "更新后的 标题", "the last complete, non-empty entry wins; a half-written line is skipped");
    writeFileSync(file, line({ type: "ai-title", aiTitle: "很早的" }) + "x".repeat(5000) + "\n" + line({ type: "assistant" }));
    assert.equal(latestAiTitle(file, 1000), undefined, "only the tail is read, and its cut first line is skipped");
    writeFileSync(file, line({ type: "summary", summary: "不是 ai-title" }));
    assert.equal(latestAiTitle(file), undefined);
    assert.equal(latestAiTitle(path.join(dir, "missing.jsonl")), undefined);
    writeFileSync(path.join(dir, "real.jsonl"), line({ type: "ai-title", aiTitle: "链接的目标" }));
    symlinkSync(path.join(dir, "real.jsonl"), path.join(dir, "link.jsonl"));
    assert.equal(latestAiTitle(path.join(dir, "link.jsonl")), undefined, "a symbolic link is not followed");
    assert.equal(latestAiTitle(dir), undefined, "a directory is not a transcript");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("titles either side shows are one line of at most 80 characters", () => {
  assert.equal(cleanSessionTitle("a\u0000b c\td"), "a b c d");
  assert.equal(cleanSessionTitle("   "), undefined);
  assert.equal(cleanSessionTitle(42), undefined);
  assert.equal(cleanSessionTitle("字".repeat(100)), "字".repeat(80));
});
