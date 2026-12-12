import test from "node:test";
import assert from "node:assert/strict";
import { projectSessions, statusText } from "../src/main/plugins/policy";
import { MessageBudget, WorkerHeartbeat } from "../src/main/plugins/budget.js";
import { isolationFor } from "../src/shared/plugins";

test("仅联网权限要求独立进程", () => {
  assert.equal(isolationFor({ permissions: ["ui.statusBar"] }), "shared");
  assert.equal(isolationFor({ permissions: ["net:example.com", "ui.statusBar"] }), "dedicated");
});

test("50 条滑动窗口和 16 KiB UTF-8 上限", () => {
  const budget = new MessageBudget();
  for (let i = 0; i < 50; i++) assert.equal(budget.check("{}", 900 + i), undefined);
  assert.match(budget.check("{}", 1001)!, /50/);
  assert.equal(budget.check("{}", 2002), undefined);
  assert.equal(budget.check("x".repeat(16384), 2002), undefined);
  assert.match(budget.check("字".repeat(5462), 2002)!, /16 KiB/);
  assert.ok(budget.check({}, 2002));
});
test("状态文字按 Unicode 字符计数，移除控制和双向控制符", () => {
  assert.deepEqual(statusText({ text: "\u202e\n" + "🌿".repeat(55), tone: "warn" }), { text: "🌿".repeat(40), tone: "warn" });
  assert.equal(statusText({ text: "内容", tone: "error" }), undefined);
  assert.deepEqual(statusText({ text: "倒计时" }), { text: "倒计时", tone: "normal" });
});
test("会话投影仅保留指定元数据，自动标题不能泄露首条消息", () => {
  const meta = { id: "s", workspace: "/private/users/example/work", title: "正文", model: "", updatedAt: 0, createdAt: 0,
    items: [{ text: "正文" }], input: { path: "/private/file" }, carryOver: ["其他内容"] };
  const state = projectSessions([meta], () => ({ status: "ready", contextTokens: 42, lastTurnEndedAt: 123 }));
  assert.deepEqual(state.sessions, [{ id: "s", title: "work", status: "ready", live: true, contextTokens: 42, lastTurnEndedAt: 123 }]);
  const windows = { ...meta, workspace: "C:\\Users\\test\\项目", titleByUser: true, title: "/private/work" };
  assert.equal(projectSessions([windows], () => undefined).sessions[0].title, "项目");
  assert.equal(projectSessions([{ ...windows, title: "研究" }], () => undefined).sessions[0].title, "研究");
});

test("有回应按最后一次 pong 延长六秒，过期或重放的回应无效", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let nonce = "", failures = 0;
  const heartbeat = new WorkerHeartbeat(value => { nonce = value; }, () => failures++);
  t.mock.timers.tick(2000);
  assert.ok(nonce);
  t.mock.timers.tick(200);
  assert.equal(heartbeat.acknowledge({ pong: nonce }), false);
  assert.equal(heartbeat.acknowledge("pong:" + nonce), true);
  assert.equal(heartbeat.acknowledge("pong:" + nonce), false);
  t.mock.timers.tick(5999);
  assert.equal(failures, 0);
  t.mock.timers.tick(1);
  assert.equal(failures, 1);
  heartbeat.close();
});
