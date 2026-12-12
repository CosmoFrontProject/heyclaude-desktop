import test from "node:test";
import assert from "node:assert/strict";
import { MobileFailure, parseCall } from "../src/main/mobile/calls";
import type { MobileMethod, MobileMethods } from "../src/shared/mobile-protocol";
const key = { key: "local" }, tool = { ...key, toolId: "step" }, task = { ...key, taskId: "task" };
const valid = {
  "sessions.list": {}, "session.unwatch": {}, "session.open": key, "session.resume": key,
  "session.create": { serverId: "srv", workspace: "/work", model: "", effort: null, mode: "ask", text: "一" },
  "workspaces.recent": { serverId: "srv" }, "session.send": { ...key, text: "一", images: [], nextStepId: "next" },
  "session.interrupt": key, "session.continueTurn": key, "session.compact": key, "session.dismissSide": key,
  "session.cancelQueued": { ...key, ticket: "ticket" }, "session.decide": { ...tool, decision: "allow" },
  "session.answer": { ...tool, answers: [{ selected: [0], other: "" }] }, "session.skipQuestion": tool,
  "session.reviewPlan": { ...tool, approved: false, comment: "" }, "session.setMode": { ...key, mode: "plan" },
  "session.setModel": { ...key, model: "test", effort: "high" }, "session.stopCommand": tool, "session.taskOutput": task,
  "session.stopTask": task, "session.wakeNow": key, "session.cancelWakeup": key,
} satisfies { [M in MobileMethod]: MobileMethods[M]["params"] };

function check(method: string, params: unknown) { return parseCall({ type: "call", id: 1, method, params }); }
const error = (code: string) => (e: unknown) => e instanceof MobileFailure && e.code === code;
for (const [method, params] of Object.entries(valid)) test(`手机协议逐字段校验 ${method}`, () => {
  assert.equal(check(method, params).method, method);
  for (const bad of [null, [], 1, { ...params, extra: 1 }]) assert.throws(() => check(method, bad), error("bad_request"));
  for (const field of Object.keys(params)) assert.throws(() => check(method, { ...params, [field]: {} }), error("bad_request"), field);
});

test("检查嵌套数组、枚举、文字和型号长度、空消息、未知方法及禁止模式", () => {
  for (const answers of [[null], [{}], [{ selected: [-1] }], [{ selected: [0.5] }], [{ selected: [], other: 1 }]])
    assert.throws(() => check("session.answer", { ...tool, answers }), error("bad_request"));
  for (const images of [[{}], [{ data: "非图片" }], Array(5).fill({ data: "AAAA" })])
    assert.throws(() => check("session.send", { ...key, text: "", images }), error("bad_request"));
  for (const text of [" ", "一".repeat(100001)]) assert.throws(() => check("session.send", { ...key, text }), error("bad_request"));
  assert.throws(() => check("session.setModel", { ...key, model: "x".repeat(201) }), error("bad_request"));
  assert.throws(() => check("session.setModel", { ...key, effort: "invalid" }), error("bad_request"));
  assert.throws(() => check("session.setMode", { ...key, mode: "invalid" }), error("bad_request"));
  for (const method of ["session.setMode", "session.create"]) assert.throws(() => check(method, { ...valid["session.create"], mode: "bypass" }), error("forbidden"));
  for (const method of ["constructor", "__proto__", "session.delete"]) assert.throws(() => check(method, key), error("bad_request"));
});

test("errors: the session's Chinese messages reach the phone as they are; low-level English ones do not", async () => {
  const { mobileError } = await import("../src/main/mobile/gateway");
  assert.deepEqual(mobileError(new Error("这一轮结束后才能切换")), { code: "failed", message: "这一轮结束后才能切换" });
  assert.deepEqual(mobileError(new Error("「家里」的连接配置已更改，请重试。")), { code: "failed", message: "「家里」的连接配置已更改，请重试。" });
  for (const e of [new Error("ECONNREFUSED 10.0.0.5:22"), new Error(""), "x", undefined])
    assert.equal(mobileError(e).message, "操作失败，请在电脑上查看会话或服务器状态");
});
