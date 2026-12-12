// Issue #9: the server tells the client when it stops waiting for a forwarded call or a permission request.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveSession, type SessionSocket } from "../src/main/session";
import type { SavedSession, ToolItem } from "../src/shared/types";
import type { ServerMsg } from "../../src/protocol";
import { Socket } from "./session-socket";

async function until(predicate: () => boolean) {
  for (let i = 0; i < 1000 && !predicate(); i++) await delay(5);
  assert.ok(predicate(), "session did not settle");
}
async function fixture(t: { after(fn: () => Promise<void>): void }, mode: "ask" | "auto" = "ask") {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hc-cancel-")));
  const socket = new Socket();
  const saved: SavedSession[] = [];
  const attention: boolean[] = [];
  const session = new LiveSession({
    serverUrl: "ws://unused.invalid", token: "fixture", apiKey: "fixture",
    model: "test", mode,
  }, root, {
    item() {}, status() {}, saved(item) { saved.push(structuredClone(item)); }, attention: (value) => attention.push(value),
  }, () => socket as unknown as SessionSocket);
  t.after(async () => { await session.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  socket.receive({ type: "ready", sessionId: "fixture", model: "test", secret: "fixture", resumed: false, nativeAuto: mode === "auto", capabilities: { cancel: true } });
  session.sendUser("检查工作区");
  const item = (id: string) => session.items.find((item): item is ToolItem => item.kind === "tool" && item.id === id);
  const replies = (id: string) => socket.sent.filter((message) => (message.type === "tool_result" || message.type === "permission_response") && message.id === id);
  const cancel = (target: "tool_call" | "permission_request", id: string, reason: Extract<ServerMsg, { type: "cancel" }>["reason"] = "timeout") =>
    socket.receive({ type: "cancel", target, id, reason });
  return { root, socket, saved, attention, session, item, replies, cancel };
}

test("hello declares that this client understands cancel", async (t) => {
  const f = await fixture(t);
  f.socket.emit("open");
  const hello = f.socket.sent.find((message) => message.type === "hello");
  assert.equal(hello?.type === "hello" && hello.capabilities?.cancel, true);
});

test("an expired hard-rule card is withdrawn: a late Allow runs nothing and nothing is sent back", async (t) => {
  // Upstream already allowed it; in 每次询问 the local hard rule still asks (under native Auto it would just run).
  const f = await fixture(t, "ask");
  const input = { command: "printf ' sudo harmless' > ran.txt" };
  f.socket.receive({ type: "tool_call", id: "late", name: "bash", input, autoModeVerdict: { behavior: "allow" } });
  await until(() => f.session.needsInput);
  assert.equal(f.item("late")?.status, "awaiting");
  f.cancel("tool_call", "late");
  await until(() => f.item("late")?.status === "denied");
  assert.equal(f.session.needsInput, false);
  assert.equal(f.attention.at(-1), false, "the sidebar no longer asks for the user");
  assert.deepEqual(f.item("late")?.delivery, { state: "cancelled", note: "服务器等待超时，已放弃这次调用" });
  f.session.decide("late", "allow");
  await delay(150);
  assert.equal(existsSync(path.join(f.root, "ran.txt")), false, "a stale approval must not execute");
  assert.deepEqual(f.replies("late"), [], "the server already discarded this call");
  const row = f.saved.at(-1)?.items.find((item) => item.id === "late");
  assert.equal(row?.kind === "tool" && row.delivery?.state, "cancelled", "the saved transcript keeps the marker");
});

test("a withdrawn SDK permission card sends no answer and its tool call can no longer run", async (t) => {
  const f = await fixture(t);
  const input = { command: "printf approved > ran.txt" };
  f.socket.receive({ type: "permission_request", id: "permission-call", toolUseId: "call", tool: "mcp__local__bash", input });
  await until(() => f.session.needsInput);
  f.cancel("permission_request", "permission-call", "cancelled");
  await until(() => f.item("call")?.status === "denied");
  assert.equal(f.session.needsInput, false);
  assert.deepEqual(f.item("call")?.delivery, { state: "cancelled", note: "Claude Code 取消了这次调用" });
  f.session.decide("call", "allow");
  await delay(100);
  assert.deepEqual(f.replies("permission-call"), []);
  // Even if a call with that ID arrived after all, it was never approved here.
  f.socket.receive({ type: "tool_call", id: "call", name: "bash", input });
  await delay(150);
  assert.equal(existsSync(path.join(f.root, "ran.txt")), false);
});

test("a withdrawn question is dismissed without an answer", async (t) => {
  const f = await fixture(t);
  f.socket.receive({ type: "permission_request", id: "permission-question", toolUseId: "question", tool: "AskUserQuestion",
    input: { questions: [{ header: "范围", question: "检查哪里？", options: [{ label: "测试" }, { label: "文档" }] }] } });
  await until(() => f.session.needsInput);
  f.cancel("permission_request", "permission-question", "turn_ended");
  await until(() => !f.session.needsInput);
  assert.equal(f.item("question")?.status, "denied");
  assert.equal(f.item("question")?.delivery?.state, "cancelled");
  f.session.answer("question", [{ selected: [0] }]);
  await delay(50);
  assert.deepEqual(f.replies("permission-question"), []);
});

test("a running foreground command is stopped; its row is marked and its result is not sent", async (t) => {
  const f = await fixture(t, "auto");
  const started = Date.now();
  f.socket.receive({ type: "tool_call", id: "slow", name: "bash", input: { command: "sleep 8; printf finished" }, autoModeVerdict: { behavior: "allow" } });
  await until(() => f.item("slow")?.status === "running");
  await delay(200);
  f.cancel("tool_call", "slow");
  await until(() => f.item("slow")?.status === "error" || f.item("slow")?.status === "done");
  assert.ok(Date.now() - started < 6000, "the command was stopped rather than waited for");
  assert.deepEqual(f.item("slow")?.delivery, { state: "cancelled", note: "服务器等待超时，已放弃这次调用；命令已停止" });
  assert.doesNotMatch(f.item("slow")?.result ?? "", /finished/);
  assert.deepEqual(f.replies("slow"), []);
  // Other foreground work in the session is untouched: the next call runs normally.
  f.socket.receive({ type: "tool_call", id: "next", name: "bash", input: { command: "printf next" }, autoModeVerdict: { behavior: "allow" } });
  await until(() => f.replies("next").length === 1);
  assert.equal(f.item("next")?.delivery, undefined);
});

test("a result that was produced but not received is marked undelivered, and is not resent after reconnecting", async (t) => {
  const f = await fixture(t);
  f.socket.receive({ type: "tool_call", id: "read", name: "read_file", input: { path: "." } });
  await until(() => f.replies("read").length === 1);
  f.cancel("tool_call", "read", "turn_ended");
  assert.equal(f.item("read")?.status, "done");
  assert.deepEqual(f.item("read")?.delivery, { state: "undelivered", note: "本轮已结束，服务器不再等待这次调用；Claude 没有收到这次结果" });
  const row = f.saved.at(-1)?.items.find((item) => item.id === "read");
  assert.equal(row?.kind === "tool" && row.delivery?.state, "undelivered");
  // A reconnect replays cached replies for calls the server still waits for; this one it gave up on.
  f.socket.receive({ type: "tool_call", id: "read", name: "read_file", input: { path: "." } });
  await delay(50);
  assert.equal(f.replies("read").length, 1);
  // The user's own interrupt is not reported as an undelivered surprise.
  f.socket.receive({ type: "tool_call", id: "read2", name: "read_file", input: { path: "." } });
  await until(() => f.replies("read2").length === 1);
  f.cancel("tool_call", "read2", "interrupted");
  assert.equal(f.item("read2")?.delivery, undefined);
});

test("rows show cancelled and undelivered quietly, and groups count undelivered results", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { ToolCard } = await import("../src/renderer/src/ToolCard");
  const { operationSummary } = await import("../src/renderer/src/presentation");
  const base: ToolItem = { kind: "tool", id: "x", name: "bash", input: { command: "printf hi" }, status: "done", decidedBy: "user", result: "hi" };
  const undelivered = { ...base, delivery: { state: "undelivered" as const, note: "服务器等待超时，已放弃这次调用；Claude 没有收到这次结果" } };
  const html = renderToStaticMarkup(createElement(ToolCard, { item: undelivered, live: true, onError() {} }));
  assert.match(html, /badge muted[^>]*>未送达</);
  const withdrawn = { ...base, status: "denied" as const, decidedBy: "server" as const, reason: "服务器等待超时，已放弃这次调用",
    delivery: { state: "cancelled" as const, note: "服务器等待超时，已放弃这次调用" } };
  const cancelledHtml = renderToStaticMarkup(createElement(ToolCard, { item: withdrawn, live: true, onError() {} }));
  assert.match(cancelledHtml, /badge muted[^>]*>已取消</);
  assert.doesNotMatch(cancelledHtml, /已拒绝|badge deny/, "the user did not deny it");
  assert.doesNotMatch(cancelledHtml, /approval-allow|autofocus/i, "a withdrawn card has no buttons");
  assert.equal(operationSummary([{ item: undelivered, children: [] }, { item: { ...base, id: "y" }, children: [] }]), "运行了 2 条命令，1 个结果未送达");
  assert.equal(operationSummary([{ item: withdrawn, children: [] }, { item: { ...base, status: "denied" }, children: [] }]), "1 个操作已拒绝，1 个操作已取消");
});

test("issue #20: 终止 stops one running foreground command; Claude is told and the turn goes on", async (t) => {
  const f = await fixture(t, "auto");
  const started = Date.now();
  f.socket.receive({ type: "tool_call", id: "stuck", name: "bash", input: { command: "sleep 8; printf finished" }, autoModeVerdict: { behavior: "allow" } });
  await until(() => f.item("stuck")?.status === "running");
  assert.equal(f.session.stopCommand("other"), false, "an unknown call");
  await delay(200);
  assert.equal(f.session.stopCommand("stuck"), true);
  await until(() => f.replies("stuck").length === 1);
  assert.ok(Date.now() - started < 6000, "stopped, not waited for");
  const reply = f.replies("stuck")[0];
  assert.ok(reply.type === "tool_result" && reply.isError);
  assert.match(reply.type === "tool_result" ? reply.text : "", /用户在桌面端终止了这条命令/);
  assert.doesNotMatch(reply.type === "tool_result" ? reply.text : "", /finished/);
  assert.equal(f.item("stuck")?.stoppedByUser, true);
  assert.equal(f.item("stuck")?.delivery, undefined);
  assert.equal(f.session.status, "busy", "the turn was not interrupted");
  assert.equal(f.session.stopCommand("stuck"), false, "already finished");
  // Background commands and other tools are not stopped this way.
  f.socket.receive({ type: "tool_call", id: "bg", name: "bash", input: { command: "sleep 3", run_in_background: true }, autoModeVerdict: { behavior: "allow" } });
  await until(() => f.replies("bg").length === 1);
  assert.equal(f.session.stopCommand("bg"), false);
  f.socket.receive({ type: "tool_call", id: "next", name: "bash", input: { command: "printf next" }, autoModeVerdict: { behavior: "allow" } });
  await until(() => f.replies("next").length === 1);
  assert.equal(f.item("next")?.stoppedByUser, undefined);
});
