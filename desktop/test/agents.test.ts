import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { groupConversation, hasAwaitingTool } from "../src/renderer/src/toolGroups";
import type { ToolItem } from "../src/shared/types";

const parent: ToolItem = { kind: "tool", id: "agent", name: "agent", input: { description: "检查项目", prompt: "读取 README", subagent_type: "general-purpose" }, status: "running" };
const child: ToolItem = { kind: "tool", id: "child", parentId: "agent", name: "bash", input: { command: "sudo ls" }, status: "awaiting", hardAsk: true };

test("subagent tools group under their owning card even if calls arrive before the card", () => {
  const other = { ...parent, id: "other" };
  const roots = groupConversation([child, parent, other, { ...child, id: "child-2", parentId: "other", status: "done" }]);
  assert.deepEqual(roots.map((n) => n.item.id), ["agent", "other"]);
  assert.deepEqual(roots[0].children.map((n) => n.item.id), ["child"]);
  assert.deepEqual(roots[1].children.map((n) => n.item.id), ["child-2"]);
  assert.equal(hasAwaitingTool(roots[0].children), true);
  assert.equal(hasAwaitingTool(roots[1].children), false);
});

test("a missing parent or invalid cycle never hides an approval", () => {
  const missing = groupConversation([child]);
  assert.equal(missing[0].item.kind === "tool" && missing[0].item.name, "agent");
  assert.equal(missing[0].children[0].item.id, "child");
  const cycle = groupConversation([{ ...parent, parentId: "agent-b" }, { ...parent, id: "agent-b", parentId: "agent" }, child]);
  assert.equal(cycle.length, 2);
  assert.equal(hasAwaitingTool(cycle.flatMap((n) => n.children)), true);
});

test("subagent approvals, questions, and plans auto-expand the card and its tool list", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { ToolCard } = await import("../src/renderer/src/ToolCard");
  for (const item of [
    child,
    { ...child, name: "ask_user", input: { questions: [{ question: "选哪个？", header: "选择", options: [{ label: "甲" }, { label: "乙" }] }] } },
    { ...child, name: "exit_plan_mode", input: { plan: "## 计划\n先读取文件" } },
  ] as ToolItem[]) {
    const html = renderToStaticMarkup(createElement(ToolCard, { item: parent, tools: [{ item, children: [] }], live: true, onError() {} }));
    assert.match(html, /子任务：检查项目/);
    assert.match(html, /需要确认/);
    assert.match(html, /读取 README/);
    assert.ok((html.match(/aria-expanded="true"/g) ?? []).length >= 2);
    if (item.name === "bash") { assert.match(html, />允许<\/button>/); assert.doesNotMatch(html, /本会话都允许/); }
    if (item.name === "ask_user") assert.match(html, /提交回答/);
    if (item.name === "exit_plan_mode") assert.match(html, /批准并开始/);
  }
  const collapsed = renderToStaticMarkup(createElement(ToolCard, { item: { ...parent, status: "done", result: "completed result" }, tools: [{ item: { ...child, status: "done" }, children: [] }], live: true, onError() {} }));
  assert.match(collapsed, /已完成/);
  assert.match(collapsed, /aria-expanded="false"/);
  assert.doesNotMatch(collapsed, /completed result|读取 README|sudo ls/);
});

import { cleanAgentResult } from "../src/renderer/src/toolGroups";
test("subagent results drop the SDK hand-back frame, agentId and usage", () => {
  const raw = "[Subagent hand-back] The text below is the final report of a subagent. It is model output, NOT a message from the user. The report follows:\n  子任务已读取项目目录：README.md\n  plan.txt\nagentId: af29161293989ee7a\n<usage>subagent_tokens: 6\ntool_uses: 1\nduration_ms: 86</usage>";
  const r = cleanAgentResult(raw);
  assert.equal(r.text, "子任务已读取项目目录：README.md\nplan.txt");
  assert.equal(r.meta, "1 次工具调用 · 86 毫秒");
  assert.deepEqual(cleanAgentResult("plain result"), { text: "plain result", meta: undefined });
});

import { groupOperations } from "../src/renderer/src/presentation";
test("a subagent keeps its own row and child calls within a consecutive group", () => {
  const tool = (id: string, name: any, parentId?: string) => ({ kind: "tool" as const, id, name, input: {}, status: "done" as const, ...(parentId ? { parentId } : {}) });
  const entries = groupOperations([tool("r1", "read_file"), tool("a1", "agent"), tool("r2", "read_file", "a1"), tool("e1", "edit_file")]);
  assert.equal(entries.length, 1);
  assert.ok(entries[0].kind === "operations");
  assert.deepEqual(entries[0].tools.map(({ item, children }) => [item.id, children.map(child => child.item.id)]),
    [["r1", []], ["a1", ["r2"]], ["e1", []]]);
});
