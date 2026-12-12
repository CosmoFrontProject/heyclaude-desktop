import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describeTaskSchedule, describeTaskTime, scheduleApprovalLabels, scheduleApprovalRows } from "../src/shared/schedule-display";
import type { ScheduledTask, ToolItem } from "../src/shared/types";

const task: ScheduledTask = {
  id: "daily", title: "检查依赖更新", prompt: "查看依赖更新，列出结果。", workspace: "/project/current",
  schedule: { type: "cron", expr: "0 9 * * *" }, mode: "auto", enabled: true,
  createdAt: 1, nextRunAt: Date.parse("2026-11-13T09:00:00+08:00"),
};

test("schedule descriptions use local cron text and an unambiguous once time", () => {
  assert.equal(describeTaskSchedule(task.schedule), "每天 09:00（本机时间）");
  assert.equal(describeTaskSchedule({ type: "cron", expr: "30 8 * * 1-5" }), "工作日 08:30（本机时间）");
  const at = Date.parse("2026-12-01T09:30:00+08:00");
  assert.equal(describeTaskSchedule({ type: "once", at }), `一次：${describeTaskTime(at)}`);
  assert.notEqual(describeTaskTime(at), "Invalid Date");
  assert.equal(describeTaskTime(), "无");
});

test("approval rows retain context and show every changed execution field", () => {
  const after = { ...task, title: "周末检查", prompt: "只列出安全更新。", schedule: { type: "cron" as const, expr: "0 10 * * 6" }, mode: "ask" as const, enabled: false, nextRunAt: undefined };
  const rows = scheduleApprovalRows({ action: "update", before: task, after });
  assert.deepEqual(rows.filter((row) => row.changed).map((row) => row.label), ["标题", "任务内容", "时间表", "下次运行", "审批模式", "状态"]);
  assert.deepEqual(rows.find((row) => row.label === "审批模式"), { label: "审批模式", before: "Auto", after: "每次询问", changed: true });
  assert.deepEqual(rows.find((row) => row.label === "工作目录"), { label: "工作目录", before: task.workspace, after: task.workspace, changed: false });
  const deleted = scheduleApprovalRows({ action: "delete", before: task });
  assert.equal(deleted.find((row) => row.label === "任务内容")?.before, task.prompt);
  assert.ok(deleted.every((row) => row.after === undefined && !row.changed));
  assert.equal(scheduleApprovalLabels.create.confirm, "创建");
  assert.equal(scheduleApprovalLabels.delete.confirm, "删除");
});

async function render(item: ToolItem, live = true) {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { ToolCard } = await import("../src/renderer/src/ToolCard");
  return renderToStaticMarkup(createElement(ToolCard, { item, live, onError() {} }));
}

const create: ToolItem = {
  kind: "tool", id: "create", name: "schedule_task", input: {}, status: "awaiting", hardAsk: true,
  scheduleApproval: { action: "create", after: task },
};

test("create cards display the full approval context with no session-wide or implicit approval", async () => {
  const html = await render(create);
  for (const text of [task.title, task.prompt, task.workspace, "每天 09:00", "下次运行", "审批模式", "Auto", "需要确认", ">创建</button>", ">不要</button>"]) assert.ok(html.includes(text), text);
  assert.match(html, /aria-expanded="true"/);
  assert.doesNotMatch(html, /本会话都允许|autofocus|autoFocus/);
  const closed = await render({ ...create, status: "done", result: "保存成功" });
  assert.match(closed, /aria-expanded="false"/);
  assert.doesNotMatch(closed, /保存成功|查看依赖更新，列出结果。|>创建<\/button>/);
  assert.doesNotMatch(await render(create, false), />创建<\/button>/);
});

test("update and delete approval cards expose changes and the affected task", async () => {
  const update = await render({ ...create, name: "update_scheduled_task", scheduleApproval: { action: "update", before: task, after: { ...task, prompt: "改为只检查安全更新" } } });
  assert.match(update, /<del>查看依赖更新，列出结果。<\/del><ins>改为只检查安全更新<\/ins>/);
  assert.match(update, />保存更改<\/button>/);
  const deleted = await render({ ...create, name: "delete_scheduled_task", scheduleApproval: { action: "delete", before: task } });
  assert.match(deleted, /删除后不再触发/);
  assert.ok(deleted.includes(task.prompt));
  assert.match(deleted, />删除<\/button>/);
  assert.doesNotMatch(deleted, /本会话都允许/);
});

test("notification approval previews both title and body, including escaped markup", async () => {
  const html = await render({ kind: "tool", id: "notify", name: "notify_user", input: { title: "检查完成", body: "发现 <script> 更新" }, status: "awaiting" });
  assert.match(html, /发送通知/);
  assert.match(html, /检查完成/);
  assert.match(html, /发现 &lt;script&gt; 更新/);
  assert.doesNotMatch(html, /<script>|autofocus|autoFocus/);
});

test("the fixed dock includes pending child tools, shows one request and never autofocuses approval", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { PendingReview } = await import("../src/renderer/src/App");
  const html = renderToStaticMarkup(createElement(PendingReview, {
    items: [create, { ...create, id: "child", parentId: "agent" }, { ...create, id: "done", status: "done" }], onError() {},
  }));
  assert.match(html, /需要确认 · 2 项/);
  assert.match(html, /data-testid="approval-dock"/);
  assert.match(html, /1\/2/);
  assert.match(html, />创建<\/button>/);
  assert.match(html, /hidden=""/);
  assert.doesNotMatch(html, /autofocus|autoFocus/);
  assert.equal(renderToStaticMarkup(createElement(PendingReview, { items: [{ ...create, status: "done" }], onError() {} })), "");
});
