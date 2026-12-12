import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatItem, SessionMeta, ToolItem } from "../src/shared/types";
import { rankCommands, callTimeLine, dateGroup, diffCounts, duration, formatLocalClock, fuzzyFiles, groupOperations, groupSessions, jsonSummary, flattenTools, operationSummary } from "../src/renderer/src/presentation";
import { CodeBlock, Message, resolveInlineFile } from "../src/renderer/src/Message";
import { highlight } from "../src/renderer/src/highlight";

const tool = (id: string, name: ToolItem["name"] = "read_file", status: ToolItem["status"] = "done"): ToolItem => ({ kind: "tool", id, name, status, input: { path: `${id}.ts` } });

test("expanded calls show when they started and how long they ran; older records show nothing", () => {
  const started = new Date(2026, 10, 17, 14, 3, 22).getTime();
  assert.equal(formatLocalClock(started), "14:03:22");
  assert.equal(formatLocalClock(Number.NaN), "时间无效");
  assert.equal(callTimeLine({}), undefined, "records saved before call times existed");
  assert.equal(callTimeLine({ endedAt: started + 1000 }), undefined, "denied before it ran");
  assert.equal(callTimeLine({ startedAt: started }), "开始 14:03:22", "still running");
  assert.equal(callTimeLine({ startedAt: started, endedAt: started + 65_000 }), "开始 14:03:22 · 用时 1 分 5 秒");
});

test("consecutive operations group without crossing assistant text or turn boundaries", () => {
  const items: ChatItem[] = [tool("1"), tool("2", "edit_file"), { kind: "assistant", id: "message", text: "完成读取" }, tool("3", "bash"), { kind: "turn", id: "end", subtype: "success" }, tool("4")];
  const groups = groupOperations(items);
  assert.deepEqual(groups.map((g) => g.kind), ["operations", "item", "operations", "item", "operations"]);
  assert.equal(groups[0].kind === "operations" && operationSummary(groups[0].tools), "读取了 1 个文件，编辑了 1 个文件");
});

test("consecutive calls keep nested approvals under their agent and the turn unsettled", () => {
  const parent = tool("agent", "agent", "running");
  const child = { ...tool("approval", "bash", "awaiting"), parentId: parent.id, hardAsk: true };
  const groups = groupOperations([tool("1"), tool("question", "ask_user", "awaiting"), parent, child, tool("2")]);
  assert.equal(groups.length, 1);
  assert.ok(groups[0].kind === "operations");
  assert.deepEqual(groups[0].tools.map(t => t.item.id), ["1", "question", "agent", "2"]);
  assert.equal(groups[0].tools[2].children[0].item.id, "approval");
});

test("running and settled transcripts render every call once in chronological order, including nested calls", () => {
  for (const status of ["running", "awaiting", "done"] as const) {
    const busy = status !== "done";
    const items: ChatItem[] = [tool("old"), { kind: "assistant", id: "text", text: "下一步" },
      tool("read"), tool("agent", "agent", status), { ...tool("child", "read_file", status), parentId: "agent" }, tool("command", "bash", status)];
    if (!busy) items.push({ kind: "turn", id: "end", subtype: "success" });
    const history = groupOperations(items);
    const ids = history.flatMap(e => e.kind === "operations" ? flattenTools(e.tools).map(t => t.id) : [e.item.id, ...flattenTools(e.children).map(t => t.id)]);
    assert.deepEqual(ids, items.map(i => i.id));
  }
});

test("local date buckets handle midnight, Monday and month changes", () => {
  const noon = new Date(2026, 10, 12, 12).getTime();
  assert.equal(dateGroup(new Date(2026, 10, 12, 0).getTime(), noon), "今天");
  assert.equal(dateGroup(new Date(2026, 10, 11, 23, 59).getTime(), noon), "昨天");
  assert.equal(dateGroup(new Date(2026, 10, 9, 0).getTime(), noon), "本周");
  assert.equal(dateGroup(new Date(2026, 10, 8, 23, 59).getTime(), noon), "更早");
  assert.equal(dateGroup(new Date(2026, 10, 8).getTime(), new Date(2026, 10, 9, 9).getTime()), "昨天");
  assert.equal(dateGroup(new Date(2026, 9, 31).getTime(), new Date(2026, 10, 1).getTime()), "昨天");
  assert.equal(duration(65_200), "1 分 5 秒");
});

test("session search includes workspace and orders date groups by recent activity", () => {
  const now = new Date(2026, 10, 12, 12).getTime();
  const session = (id: string, updatedAt: number, needsInput = false): SessionMeta => ({ id, title: id, workspace: "/tmp/project", model: "test", createdAt: updatedAt, updatedAt, needsInput });
  const groups = groupSessions([session("new", now), session("old", now - 10 * 86_400_000, true)], "PROJECT", now);
  assert.deepEqual(groups.map((g) => g.label), ["今天", "更早"]);
  assert.equal(groupSessions(groups.flatMap((g) => g.sessions), "absent", now).length, 0);
});

test("fuzzy file matching supports subsequences, basename ranking, case and limits", () => {
  const files = ["src/application.ts", "src/App.tsx", "test/app.test.ts", "README.md"];
  assert.equal(fuzzyFiles(files, "APP")[0], "src/App.tsx");
  assert.deepEqual(fuzzyFiles(files, "sAtx"), ["src/App.tsx"]);
  assert.deepEqual(fuzzyFiles(files, "no-such-file"), []);
  assert.equal(fuzzyFiles(files, "", 2).length, 2);
  assert.deepEqual(fuzzyFiles(files, "@readme"), ["README.md"]);
});

test("diff counts exclude headers, hunk metadata and no-newline markers", () => {
  const diff = "--- a/file\n+++ b/file\n@@ -1,2 +1,3 @@\n-old\n+new\n+++literal plus line\n context\n\\ No newline at end of file\n";
  assert.deepEqual(diffCounts(diff), { added: 2, removed: 1 });
  assert.deepEqual(diffCounts(""), { added: 0, removed: 0 });
  assert.deepEqual(diffCounts("@@ -1 +1 @@\n-a\n+b\n"), { added: 1, removed: 1 });
});

test("JSON results have short summaries without expanding raw payloads", () => {
  assert.equal(jsonSummary('[{"title":"依赖检查","prompt":"long private prompt"}]'), "共 1 条记录 · 依赖检查");
  assert.equal(jsonSummary("[]"), "没有记录");
  assert.equal(jsonSummary('{"title":"测试","enabled":false}'), "测试 · 已暂停");
  assert.equal(jsonSummary("normal text"), undefined);
});

test("only verified workspace file paths are links, including line suffixes", () => {
  assert.equal(resolveInlineFile("./src/App.tsx:12:3", ["src/App.tsx"]), "src/App.tsx");
  assert.equal(resolveInlineFile("/project/src/App.tsx#L12", ["src/App.tsx"], "/project"), "src/App.tsx");
  assert.equal(resolveInlineFile("/elsewhere/src/App.tsx", ["src/App.tsx"], "/project"), undefined);
  assert.equal(resolveInlineFile("../outside", ["src/App.tsx"]), undefined);
  const html = renderToStaticMarkup(createElement(Message, { text: "读取 `src/App.tsx`，再看 `missing.ts`。", files: ["src/App.tsx"], onOpenFile() {} }));
  assert.equal((html.match(/class="file-link inline-code"/g) ?? []).length, 1);
  assert.match(html, /<code>missing.ts<\/code>/);
});

test("markdown supports code labels, safe HTML, tables, task lists and message copy", () => {
  const html = renderToStaticMarkup(createElement(Message, { text: "```typescript\nconst answer = 42;\n```\n\n|A|B|\n|-|-|\n|1|2|\n\n- [x] done\n\n<script>alert(1)</script>" }));
  assert.match(html, /code-toolbar/);
  assert.match(html, /typescript/);
  assert.match(html, /<table>/);
  assert.match(html, /type="checkbox"/);
  assert.match(html, /message-copy/);
  assert.doesNotMatch(html, /<script>/);
  const numbered = renderToStaticMarkup(createElement(CodeBlock, { code: "a\nb", language: "text", lineNumbers: true }));
  assert.match(numbered, /line-numbers/);
  assert.match(numbered, /1\n2/);
});

test("highlighting escapes injected markup and leaves unsupported languages alone", () => {
  const html = highlight('const value = "<script>alert(1)</script>";', "javascript");
  assert.match(html!, /hljs-keyword/);
  assert.doesNotMatch(html!, /<script>/);
  assert.equal(highlight("raw", "unknown-language"), undefined);
});

test("history rows do not duplicate actionable approval controls but dock retains hard asks", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { ToolCard } = await import("../src/renderer/src/ToolCard");
  const item = { ...tool("approval", "bash", "awaiting"), input: { command: "sudo true" }, hardAsk: true, reason: "需要单独确认" };
  const history = renderToStaticMarkup(createElement(ToolCard, { item, live: true, onError() {}, presentation: "history" }));
  assert.match(history, /在输入框上方处理/);
  assert.doesNotMatch(history, /data-testid="approval-allow"/);
  const dock = renderToStaticMarkup(createElement(ToolCard, { item, live: true, onError() {}, presentation: "dock" }));
  assert.match(dock, /sudo true/);
  assert.match(dock, /需要单独确认/);
  assert.match(dock, /data-testid="approval-allow"/);
  assert.doesNotMatch(dock, /approval-always/);
  assert.doesNotMatch(dock, /autofocus/i);
});

test("plain prose links existing Unicode paths and keeps punctuation outside links", () => {
  const html = renderToStaticMarkup(createElement(Message, {
    text: "查看 src/应用.ts，然后读取 README.md. **src/App.tsx** 与 missing.ts。",
    files: ["src/应用.ts", "README.md", "src/App.tsx"], onOpenFile() {},
  }));
  assert.match(html, /class="file-link">src\/应用.ts<\/button>/);
  assert.match(html, /class="file-link">README.md<\/button>\.<\/span>/);
  assert.match(html, /class="file-link">src\/App.tsx<\/button>/);
  assert.equal((html.match(/class="file-link"/g) ?? []).length, 3);
  const unsafe = renderToStaticMarkup(createElement(Message, { text: "[点我](javascript:alert(1)) <img src=x onerror=alert(1)>" }));
  assert.doesNotMatch(unsafe, /href="javascript:|<img[^>]+onerror/);
});


test("user references with spaces open only verified workspace files", () => {
  const html = renderToStaticMarkup(createElement(Message, {
    role: "user", text: "查看 `src/My File.ts` 与 `missing file.ts`",
    files: ["src/My File.ts"], onOpenFile() {},
  }));
  assert.match(html, /class="file-link inline-code">src\/My File.ts<\/button>/);
  assert.equal((html.match(/class="file-link inline-code"/g) ?? []).length, 1);
});

// ---- issue #18 ----
import { cacheHitRate, compactionText, contextMeter, formatTokens, hitRateText, preparingText, turnSideQuestionsText, turnUsageText } from "../src/renderer/src/presentation";

test("token counts, cache hit rate and the turn line", () => {
  assert.deepEqual([0, 834, 1234, 12_345, 999_999, 1_200_000].map(formatTokens), ["0", "834", "1.2k", "12k", "1000k", "1.2M"]);
  const usage = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 8000, cacheWriteTokens: 1000 };
  assert.equal(cacheHitRate(usage), 0.8);
  assert.equal(cacheHitRate({ inputTokens: 0, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }), undefined);
  assert.equal(turnUsageText(usage).text, "输入 1k · 输出 200 · 缓存读 8k / 写 1k · 缓存命中 80.0%");
  // Real agent turns sit just under 100%: never rounded up to it.
  assert.equal(hitRateText(2_672_482 / (514 + 2_672_482 + 941)), "99.9%");
  assert.equal(hitRateText(791_835 / (512 + 791_835 + 1_915)), "99.6%");
  assert.equal(hitRateText(0.8975), "89.7%");
  assert.equal(hitRateText(1), "100%");
  assert.equal(hitRateText(0), "0.0%");
  assert.match(turnUsageText({ ...usage, mainOnly: true }).title, /只统计了主对话/);
  // `/btw`: a turn whose figures include side questions says so, and why they are not listed separately.
  assert.equal(turnSideQuestionsText(2).text, "含 2 个旁路问题");
  assert.match(turnSideQuestionsText(2).title, /不单独报它们的用量.*算在这一轮里/);
});

test("the context meter changes colour as automatic compaction gets close", () => {
  assert.deepEqual(contextMeter({ usedTokens: 20_000, maxTokens: 200_000, autoCompactTokens: 167_000 }).level, "ok");
  assert.equal(contextMeter({ usedTokens: 140_000, maxTokens: 200_000, autoCompactTokens: 167_000 }).level, "warn");
  const high = contextMeter({ usedTokens: 160_000, maxTokens: 200_000, autoCompactTokens: 167_000 });
  assert.equal(high.level, "high");
  assert.equal(high.percent, 80);
  assert.match(high.title, /160k \/ 200k tokens（80%）。到 167k 左右会自动压缩/);
  assert.equal(contextMeter({ usedTokens: 190_000, maxTokens: 200_000 }).level, "high");
});

test("compaction divider and the preparing label", () => {
  assert.equal(compactionText({ kind: "compaction", id: "c", state: "running" }), "正在压缩上下文…");
  assert.equal(compactionText({ kind: "compaction", id: "c", state: "done", trigger: "auto", preTokens: 166_000, postTokens: 9000 }), "已自动压缩上下文 · 约 166k → 9k tokens");
  assert.equal(compactionText({ kind: "compaction", id: "c", state: "failed" }), "上下文压缩没有完成");
  assert.equal(preparingText({ name: "write_file", chars: 12_345 }), "正在准备 write_file…（已生成 12,345 字符）");
  assert.equal(preparingText({ name: "bash", chars: 0 }), "正在准备 bash…");
});

test("thinking folds to one line; the model menu offers the list, a typed model and effort, and says the cache starts over", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { ThinkingItem } = await import("../src/renderer/src/App");
  const thinking = renderToStaticMarkup(createElement(ThinkingItem, { text: "第一行想法\n第二行<b>细节</b>", streaming: false }));
  assert.match(thinking, /aria-expanded="false"/);
  assert.match(thinking, /第一行想法/);
  assert.doesNotMatch(thinking, /第二行/);
  const { Composer } = await import("../src/renderer/src/Composer");
  const view = { meta: { id: "s", title: "t", workspace: "/p", model: "claude-sonnet-4-6", createdAt: 1, updatedAt: 1 }, items: [], status: "ready" as const, live: true,
    aux: { tasks: [], canCompact: true, context: { usedTokens: 150_000, maxTokens: 200_000, autoCompactTokens: 167_000 },
      model: { model: "claude-sonnet-4-6", effort: "high" as const, canSwitch: true, models: [{ id: "opus", name: "Opus", resolved: "claude-opus-5-5" }] } } };
  const html = renderToStaticMarkup(createElement(Composer, { view, mode: "auto", onMode: () => {}, onError: () => {}, initialDraft: "", files: [], onSend: async () => {} }));
  assert.match(html, /data-testid="model-menu"[^>]*>Sonnet 4.6 高/);
  assert.match(html, /class="context-meter warn"[^>]*>.*75%/);
  assert.doesNotMatch(html, /autofocus/i);
  // Busy: the model cannot be switched until the turn ends.
  const busy = renderToStaticMarkup(createElement(Composer, { view: { ...view, status: "busy" as const }, mode: "auto", onMode: () => {}, onError: () => {}, initialDraft: "", files: [], onSend: async () => {} }));
  assert.match(busy, /data-testid="model-menu"[^>]*disabled=""/);
  // An older server: the model is plain text, there is no meter without data.
  const old = renderToStaticMarkup(createElement(Composer, { view: { ...view, aux: { tasks: [] } }, mode: "auto", onMode: () => {}, onError: () => {}, initialDraft: "", files: [], onSend: async () => {} }));
  assert.doesNotMatch(old, /model-menu|context-meter/);
  assert.match(old, /class="composer-model"[^>]*>Sonnet 4.6/);
});

test("issue #19: unchanged rows keep their entry objects, and only finished turns without a waiting step are settled", async () => {
  const { groupOperations, reuseEntries, turnBlocks } = await import("../src/renderer/src/presentation");
  const read = (id: string, status: ToolItem["status"] = "done"): ToolItem => ({ kind: "tool", id, name: "read_file", input: { path: "a" }, status });
  const items: ChatItem[] = [
    { kind: "user", id: "u1", text: "一" }, read("r1"), read("r2"), { kind: "assistant", id: "a1", text: "答" }, { kind: "turn", id: "t1", subtype: "success" },
    { kind: "user", id: "u2", text: "二" }, { kind: "tool", id: "w", name: "write_file", input: { path: "b" }, status: "awaiting" }, { kind: "turn", id: "t2", subtype: "success" },
    { kind: "user", id: "u3", text: "三" }, { kind: "assistant", id: "a3", text: "正在" },
  ];
  const first = groupOperations(items);
  const changed = [...items.slice(0, -1), { kind: "assistant" as const, id: "a3", text: "正在写" }];
  const second = reuseEntries(first, groupOperations(changed));
  assert.equal(second.length, first.length);
  second.forEach((entry, i) => i === second.length - 1 ? assert.notEqual(entry, first[i]) : assert.equal(entry, first[i], `entry ${i} reused`));
  // A tool that changed status gives its group a new entry.
  const finished = reuseEntries(second, groupOperations(changed.map((i) => i.id === "r2" ? { ...i } : i)));
  assert.notEqual(finished[1], second[1]);
  assert.equal(finished[0], second[0]);

  const blocks = turnBlocks(second);
  assert.deepEqual(blocks.map((b) => [b.key, b.settled]), [["i:u1", true], ["i:u2", false], ["i:u3", false]], "a turn with a step waiting for the user stays live, and so does the current one");
  assert.equal(blocks.flatMap((b) => b.entries).length, second.length);
});


test("session estimate adds reported per-turn costs and tokens, retaining gaps in older records", async () => {
  const { SessionCost } = await import("../src/renderer/src/SessionCost");
  const items: ChatItem[] = [
    { kind: "turn", id: "a", subtype: "success", costUsd: 1.25, usage: { inputTokens: 17, outputTokens: 3, cacheReadTokens: 4, cacheWriteTokens: 2 } },
    { kind: "turn", id: "b", subtype: "success", costUsd: 2.5, usage: { inputTokens: 10, outputTokens: 6, cacheReadTokens: 1, cacheWriteTokens: 4, mainOnly: true } },
    { kind: "turn", id: "legacy", subtype: "success" },
  ];
  const html = renderToStaticMarkup(createElement(SessionCost, { items }));
  assert.match(html, /\$3\.75/);
  for (const [label, value] of [["输入", 27], ["输出", 9], ["缓存读取", 5], ["缓存写入", 6]]) {
    assert.ok(html.includes(`<dt>${label}</dt><dd>${value}</dd>`));
  }
  assert.match(html, /共 3 轮，收到 2 轮费用和 2 轮 token 数据。部分轮次仅统计主对话/);
  assert.match(renderToStaticMarkup(createElement(SessionCost, { items: items.slice(-1) })), /暂无数据/);
});

test("the / menu ranks names starting with the query, then aliases, then names and descriptions containing it", () => {
  const commands = [
    { name: "autocompact", description: "Configure the auto-compact window size" },
    { name: "compact", description: "Free up context" },
    { name: "usage", aliases: ["cost", "stats"] },
    { name: "context", description: "Show what fills the context" },
    { name: "review" },
  ];
  assert.deepEqual(rankCommands(commands, "comp").map(c => c.name), ["compact", "autocompact"]);
  assert.deepEqual(rankCommands(commands, "cost").map(c => c.name), ["usage"], "an alias finds its command");
  assert.deepEqual(rankCommands(commands, "context").map(c => c.name), ["context", "compact"], "then a description that mentions it");
  assert.equal(rankCommands(commands, "").length, 5, "a bare / lists everything");
  assert.deepEqual(rankCommands(commands, "zzz"), []);
});

import { linkNeedsConfirm } from "../src/renderer/src/presentation";
test("issue #72 C: a link whose text is not its address shows the address and asks before opening", () => {
  assert.equal(linkNeedsConfirm("https://example.com/docs", "https://example.com/docs"), false);
  assert.equal(linkNeedsConfirm("https://example.com/docs/", "example.com/docs"), false);
  assert.equal(linkNeedsConfirm("https://example.com/%E6%96%87", "https://example.com/文"), false);
  assert.equal(linkNeedsConfirm("https://evil.example/c?d=c2VjcmV0", "文档"), true);
  assert.equal(linkNeedsConfirm("https://evil.example/c?d=1", "https://example.com"), true);
  assert.equal(linkNeedsConfirm("https://example.com/x", ""), true);
  assert.equal(linkNeedsConfirm("javascript:alert(1)", "x"), false); // never opened at all
  const html = renderToStaticMarkup(createElement(Message, { text: "看[文档](https://evil.example/c?d=c2VjcmV0)和 https://example.com/a" }));
  assert.match(html, /<a href="https:\/\/evil.example\/c\?d=c2VjcmV0" title="https:\/\/evil.example\/c\?d=c2VjcmV0"[^>]*data-confirm="true"/);
  assert.match(html, /<a href="https:\/\/example.com\/a" title="https:\/\/example.com\/a" target="_blank" rel="noreferrer">/);
});
