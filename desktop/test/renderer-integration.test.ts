import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatItem, SessionView, ToolItem } from "../src/shared/types";

Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
const view: SessionView = {
  meta: { id: "session", title: "检查项目", workspace: "/project", model: "test-model", createdAt: 1, updatedAt: 1 },
  items: [], status: "ready", live: true,
};
const fail = () => {};

test("approval dock shows a full escaped request, one visible queue item and no implicit approval", async () => {
  const { PendingReview } = await import("../src/renderer/src/App");
  const items: ToolItem[] = [
    { kind: "tool", id: "command", name: "bash", input: { command: "sudo echo '<script>unsafe</script>'\nprintf 'second line'" }, status: "awaiting", hardAsk: true, reason: "需逐次确认", permission: { id: "permission", suggestions: [{ type: "addRules" }] }, diff: "@@ -1 +1 @@\n-old\n+new\n" },
    { kind: "tool", id: "question", name: "ask_user", input: { questions: [{ header: "测试", question: "选一个？", options: [{ label: "甲" }, { label: "乙" }] }] }, status: "awaiting" },
    { kind: "tool", id: "plan", name: "exit_plan_mode", input: { plan: "## 工作计划\n先读取项目" }, status: "awaiting" },
  ];
  const html = renderToStaticMarkup(createElement(PendingReview, { items, onError: fail }));
  assert.match(html, /data-testid="approval-dock"/);
  assert.match(html, /1\/3/);
  assert.equal((html.match(/<div[^>]* hidden=""/g) ?? []).length, 2);
  assert.match(html, /需逐次确认/);
  assert.match(html, /printf &#x27;second line&#x27;/);
  assert.match(html, /&lt;script&gt;unsafe&lt;\/script&gt;/);
  assert.match(html, /class="del">-old/);
  assert.match(html, /class="add">\+new/);
  assert.doesNotMatch(html, /approval-always|autofocus|<script>/i);
  assert.match(html, /data-testid="approval-answer"/);
  assert.match(html, /data-testid="approval-plan-allow"/);
});

test("SDK permission cards expose session grants only for suggestions and display escaped metadata", async () => {
  const { ToolCard } = await import("../src/renderer/src/ToolCard");
  const item: ToolItem = { kind: "tool", id: "edit", name: "edit_file", input: { path: "demo.ts" }, status: "awaiting",
    permission: { id: "request", title: "修改 <demo.ts>", description: "第一行\n<script>说明</script>", reason: "Claude Code 审批原因" }, reason: "本机硬规则原因" };
  const render = (tool: ToolItem) => renderToStaticMarkup(createElement(ToolCard, { item: tool, live: true, onError: fail }));
  const ordinary = render(item);
  assert.match(ordinary, /Claude Code 请求确认/);
  assert.match(ordinary, /修改 &lt;demo.ts&gt;/);
  assert.match(ordinary, /第一行\n&lt;script&gt;说明&lt;\/script&gt;/);
  assert.match(ordinary, /Claude Code 审批原因/);
  assert.match(ordinary, /本机硬规则原因/);
  assert.doesNotMatch(ordinary, /approval-always|autofocus/i);
  assert.match(render({ ...item, permission: { ...item.permission!, suggestions: [{ type: "addRules" }] } }), /approval-always/);
  assert.doesNotMatch(render({ ...item, permission: undefined }), /approval-always/);
  assert.match(render({ ...item, status: "done", decidedBy: "native" }), /Claude Code 放行/);
  assert.match(render({ ...item, status: "done", decidedBy: "rule" }), /本机规则/);
});

test("side pane exposes testable tabs and only offers undo for live snapshots", async () => {
  const { SidePane } = await import("../src/renderer/src/SidePane");
  const props = {
    tab: "changes" as const, onTab: fail, onClose: fail, view,
    changes: [{ path: "src/demo.ts", absolutePath: "/project/src/demo.ts", diff: "@@ -1 +1,2 @@\n-old\n+new\n+more\n", undoId: "write" }],
    files: ["src/demo.ts"], filePath: null, onFile: fail, revision: "1", onError: fail,
  };
  const html = renderToStaticMarkup(createElement(SidePane, props));
  for (const tab of ["changes", "files", "background"]) assert.ok(html.includes(`data-testid="side-pane-tab-${tab}"`));
  assert.match(html, /<b>\+2<\/b><i>−1<\/i>/);
  assert.match(html, /↶ 撤销/);
  const saved = renderToStaticMarkup(createElement(SidePane, { ...props, view: { ...view, live: false } }));
  assert.doesNotMatch(saved, /↶ 撤销/);
});

test("composer and sidebar retain stable controls without focusing approval actions", async () => {
  const { Composer } = await import("../src/renderer/src/Composer");
  const { Sidebar } = await import("../src/renderer/src/Sidebar");
  const composer = renderToStaticMarkup(createElement(Composer, { view, mode: "auto", onMode: fail, onError: fail, initialDraft: "消息", files: [], onSend: async () => {} }));
  for (const id of ["composer-input", "mode-menu", "send"]) assert.ok(composer.includes(`data-testid="${id}"`));
  assert.doesNotMatch(composer, /autofocus/i);
  assert.match(composer, /Auto/);
  assert.doesNotMatch(composer, /Auto ·/, "do not announce an Auto source before the server handshake");
  const native = renderToStaticMarkup(createElement(Composer, { view: { ...view, aux: { tasks: [], nativeAuto: true } }, mode: "auto", onMode: fail, onError: fail, initialDraft: "", files: [], onSend: async () => {} }));
  assert.match(native, /Auto · 原生/);
  const fallback = renderToStaticMarkup(createElement(Composer, { view: { ...view, aux: { tasks: [], nativeAuto: false } }, mode: "auto", onMode: fail, onError: fail, initialDraft: "", files: [], onSend: async () => {} }));
  assert.match(fallback, /Auto · 本机/);
  const sidebar = renderToStaticMarkup(createElement(Sidebar, {
    sessions: [{ ...view.meta!, id: "pending", title: "<script>标题</script>", needsInput: true }, { ...view.meta!, id: "scheduled", title: "定时检查", taskId: "task" }],
    ready: true, searchRef: createRef<HTMLInputElement>(), onStart: fail, onSettings: fail, onTasks: fail, onError: fail,
  }));
  assert.match(sidebar, /aria-label="搜索会话"/);
  assert.doesNotMatch(sidebar, /data-testid="sidebar-search"/);
  assert.match(sidebar, /aria-label="定时任务"/);
  assert.match(sidebar, /&lt;script&gt;标题&lt;\/script&gt;/);
  assert.doesNotMatch(sidebar, /<script>/);
});

test("reconnecting composer retains its draft while disabling editing and sending", async () => {
  const { Composer } = await import("../src/renderer/src/Composer");
  const html = renderToStaticMarkup(createElement(Composer, {
    view: { ...view, status: "reconnecting" }, mode: "ask", onMode: fail, onError: fail,
    initialDraft: "未发送的草稿", files: [], onSend: async () => {},
  }));
  assert.match(html, /<textarea[^>]*disabled=""[^>]*>未发送的草稿<\/textarea>/);
  assert.match(html, /data-testid="send"[^>]*disabled=""/);
  assert.doesNotMatch(html, /autofocus|data-testid="interrupt"/i);
});

test("issue #17: queue while working, “继续”, resend and skip are quiet click-only controls", async () => {
  const { Composer } = await import("../src/renderer/src/Composer");
  const { DeliveryNote } = await import("../src/renderer/src/App");
  const { QuestionCard } = await import("../src/renderer/src/InteractionCard");
  const { canContinueTurn } = await import("../src/renderer/src/presentation");
  const composer = (patch: Partial<SessionView>, draft: string) => renderToStaticMarkup(createElement(Composer, {
    view: { ...view, ...patch }, mode: "auto", onMode: fail, onError: fail, initialDraft: draft, files: [], onSend: async () => {}, onContinue: fail }));
  // Busy with a server that queues: send and stop side by side; an older server keeps only stop.
  const queueing = composer({ status: "busy", aux: { tasks: [], queueMessages: true } }, "顺便看看");
  assert.match(queueing, /data-testid="send"/);
  assert.match(queueing, /data-testid="interrupt"/);
  assert.match(queueing, /Claude 会在下一步读到/);
  assert.doesNotMatch(composer({ status: "busy", aux: { tasks: [] } }, "顺便看看"), /data-testid="send"/);
  // “继续” replaces send only for an empty box after an interrupted or failed turn.
  const stopped: ChatItem[] = [{ kind: "user", id: "u", text: "检查" }, { kind: "turn", id: "t", subtype: "error_during_execution" }];
  const continuing = composer({ items: stopped }, "");
  assert.match(continuing, /data-testid="continue"[^>]*>继续</);
  assert.doesNotMatch(continuing, /autofocus/i);
  assert.doesNotMatch(composer({ items: stopped }, "新的话"), /data-testid="continue"/);
  assert.doesNotMatch(composer({ items: [stopped[0], { kind: "turn", id: "t", subtype: "success" }] }, ""), /data-testid="continue"/);
  assert.equal(canContinueTurn([...stopped, { kind: "user", id: "u2", text: "继续" }]), false);
  // Delivery notes: nothing for an ordinary delivered message; a warning and a resend link when unconfirmed.
  const note = (item: Parameters<typeof DeliveryNote>[0]["item"], live = true) => renderToStaticMarkup(createElement(DeliveryNote, { item, live, onError: fail }));
  assert.equal(note({ kind: "user", id: "a", text: "x", delivery: "delivered" }), "");
  assert.match(note({ kind: "user", id: "a", text: "x", delivery: "queued", appended: true }), /排队中/);
  const lost = note({ kind: "user", id: "a", text: "x", delivery: "unconfirmed" });
  assert.match(lost, /可能没有送达/);
  assert.match(lost, /data-testid="resend"/);
  assert.doesNotMatch(note({ kind: "user", id: "a", text: "x", delivery: "unconfirmed" }, false), /data-testid="resend"/);
  assert.match(note({ kind: "user", id: "a", text: "x", delivery: "cancelled", appended: true }), /已取消/);
  // Skip appears only when the server offers it, as a secondary button.
  const ask: ToolItem = { kind: "tool", id: "q", name: "ask_user", status: "awaiting",
    input: { questions: [{ header: "测试", question: "选一个？", options: [{ label: "甲" }, { label: "乙" }] }] }, permission: { id: "p" } };
  assert.doesNotMatch(renderToStaticMarkup(createElement(QuestionCard, { item: ask, live: true, onError: fail })), /question-skip/);
  const skippable = renderToStaticMarkup(createElement(QuestionCard, { item: { ...ask, permission: { id: "p", skippable: true } }, live: true, onError: fail }));
  assert.match(skippable, /data-testid="question-skip" class="secondary"[^>]*>跳过</);
  assert.doesNotMatch(skippable, /autofocus/i);
  assert.match(renderToStaticMarkup(createElement(QuestionCard, { item: { ...ask, status: "done", reason: "已跳过" }, live: true, onError: fail })), /已跳过/);
});
