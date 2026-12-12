// `/btw` in the desktop's main process: the card's life, what reaches the server, and what never reaches the
// conversation or the disk. A simulated connection; no server, no model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Socket } from "./session-socket";
import { LiveSession, type SessionConfig, type SessionSocket } from "../src/main/session";
import { SideQuestionState, sendSideQuestion } from "../src/main/side-question";
import { sessionMarkdown } from "../src/shared/export-markdown";
import type { ClientMsg, ServerCapabilities } from "../../src/protocol";
import { SIDE_COMMAND_HELP, SIDE_DISCONNECTED } from "../../src/side-question";
import type { SavedSession } from "../src/shared/types";

const CAPS: ServerCapabilities = { userMessageIds: true, queuedMessages: true, sideQuestion: true };

async function fixture(capabilities: ServerCapabilities | null = CAPS, config: Partial<SessionConfig> = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-side-desktop-"));
  const sockets: Socket[] = [];
  const saved: SavedSession[] = [];
  let auxEvents = 0;
  const session = new LiveSession({ serverUrl: "ws://unused.invalid", token: "test-placeholder", apiKey: "test-placeholder", model: "test", mode: "ask", ...config }, root, {
    item() {}, status() {}, aux: () => { auxEvents++; }, saved: (s) => { saved.push(structuredClone(s)); },
  }, () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as SessionSocket; });
  const ready = (socket: Socket, resumed: false | "live" = false) => socket.receive({ type: "ready", secret: "test-secret", resumed, nativeAuto: false, sessionId: "test-session-id", model: "test",
    ...(capabilities ? { capabilities } : {}), ...(resumed ? { seq: 50 } : {}) });
  sockets[0].emit("open");
  ready(sockets[0]);
  return { root, sockets, saved, session, ready, get socket() { return sockets.at(-1)!; }, get auxEvents() { return auxEvents; },
    async cleanup() { await session.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}
const hello = (socket: Socket) => socket.sent.find((m): m is Extract<ClientMsg, { type: "hello" }> => m.type === "hello")!;
const questions = (socket: Socket) => socket.sent.filter((m): m is Extract<ClientMsg, { type: "side_question" }> => m.type === "side_question");
const cancels = (socket: Socket) => socket.sent.filter((m): m is Extract<ClientMsg, { type: "side_question_cancel" }> => m.type === "side_question_cancel");
const everything = (f: Awaited<ReturnType<typeof fixture>>) => JSON.stringify([f.saved, f.session.items, f.saved.map((s) => sessionMarkdown(s.meta, s.items))]);

test("/btw goes to the side: a card, no message, no row, no turn; the answer arrives and nothing of it is saved", async () => {
  const f = await fixture();
  try {
    assert.equal(hello(f.socket).capabilities?.sideQuestion, true, "the client declares the capability");
    assert.equal(f.session.sideQuestions, true);
    assert.equal(f.session.aux().sideQuestion, true);
    assert.equal(f.session.aux().side, undefined);
    // An ordinary conversation first, then a side question while Claude is working.
    f.session.sendUser("请检查项目");
    assert.equal(f.session.status, "busy");
    const items = f.session.items.length;
    const messages = f.socket.sent.filter((m) => m.type === "user_message").length;
    assert.equal(sendSideQuestion(f.session, "  /btw 这个函数是干嘛的  ", 0), true);
    const [question] = questions(f.socket);
    assert.match(question.id, /^[0-9a-f-]{36}$/);
    assert.equal(question.text, "这个函数是干嘛的");
    assert.equal(f.socket.sent.filter((m) => m.type === "user_message").length, messages, "no user_message was sent");
    assert.equal(f.session.items.length, items, "no row in the conversation");
    assert.equal(f.session.status, "busy", "the running turn is not touched");
    assert.deepEqual(f.session.aux().side, { id: question.id, question: "这个函数是干嘛的", answer: "", state: "answering" });
    // This server sends one final message; pieces before it (a server that streams) are accepted too.
    f.socket.receive({ type: "side_answer", id: question.id, delta: "它负责" });
    f.socket.receive({ type: "side_answer", id: question.id, delta: "**解析**参数。" });
    assert.deepEqual(f.session.aux().side, { id: question.id, question: "这个函数是干嘛的", answer: "它负责**解析**参数。", state: "answering" });
    // Another question's answer, or one without the card's ID, changes nothing.
    f.socket.receive({ type: "side_answer", id: "00000000-0000-4000-8000-000000000000", delta: "别的问题" });
    f.socket.receive({ type: "side_answer", id: "00000000-0000-4000-8000-000000000000", done: true, text: "别的回答" });
    assert.equal(f.session.aux().side?.state, "answering");
    // Fields this client does not know (a token count from some other server) change nothing.
    f.socket.receive({ type: "side_answer", id: question.id, done: true, text: "它负责**解析**参数，并返回结果。", usage: { inputTokens: 1200 } } as never);
    assert.deepEqual(f.session.aux().side, { id: question.id, question: "这个函数是干嘛的", answer: "它负责**解析**参数，并返回结果。", state: "done" });
    // Late pieces after the end are ignored.
    f.socket.receive({ type: "side_answer", id: question.id, delta: "多余" });
    assert.equal(f.session.aux().side?.answer, "它负责**解析**参数，并返回结果。");
    // The turn ends as usual; the transcript, the saved record and the export know nothing of the side question.
    f.socket.receive({ type: "text_delta", text: "检查完了。", seq: 3 });
    f.socket.receive({ type: "turn_end", subtype: "success", costUsd: 0.01, seq: 4 });
    assert.equal(f.session.status, "ready");
    assert.ok(f.saved.length > 0);
    assert.doesNotMatch(everything(f), /这个函数是干嘛的|解析|旁路|"side"|side_question|side_answer/);
    assert.equal(f.session.items.filter((i) => i.kind === "user").length, 1);
    assert.equal(f.session.aux().side?.state, "done", "the card stays until it is closed");
    // Closing a finished card tells the server nothing (there is nothing left to cancel).
    f.session.dismissSide();
    assert.equal(f.session.aux().side, undefined);
    assert.deepEqual(cancels(f.socket), []);
    // The next question replaces nothing in the conversation either.
    assert.equal(sendSideQuestion(f.session, "/btw\n第二个问题", 0), true);
    assert.equal(questions(f.socket).at(-1)!.text, "第二个问题");
    assert.equal(f.session.status, "ready", "a side question starts no turn");
    // What the server really sends: the whole answer in one message, nothing before it.
    f.socket.receive({ type: "side_answer", id: questions(f.socket).at(-1)!.id, done: true, text: "一次到位的回答" });
    assert.deepEqual(f.session.aux().side, { id: questions(f.socket).at(-1)!.id, question: "第二个问题", answer: "一次到位的回答", state: "done" });
  } finally { await f.cleanup(); }
});

test("a turn whose cost and tokens include side questions says so, on screen and in the export; the question itself is still nowhere", async () => {
  const f = await fixture({ ...CAPS, turnCost: true, turnUsage: true });
  try {
    f.session.sendUser("第一条消息");
    f.socket.receive({ type: "turn_end", subtype: "success", costUsd: 0.01, turnCostUsd: 0.01, seq: 2 });
    sendSideQuestion(f.session, "/btw 不该被保存的问题", 0);
    f.socket.receive({ type: "side_answer", id: questions(f.socket)[0].id, done: true, text: "不该被保存的回答" });
    f.session.sendUser("第二条消息");
    // The server counted one side question into this turn's figures (Claude Code reports no separate ones).
    f.socket.receive({ type: "turn_end", subtype: "success", costUsd: 0.05, turnCostUsd: 0.04, sideQuestions: 1, seq: 4 });
    const turns = f.session.items.filter((i) => i.kind === "turn");
    assert.deepEqual(turns.map((t) => [t.costUsd, t.sideQuestions]), [[0.01, undefined], [0.04, 1]]);
    const record = f.saved.at(-1)!;
    const markdown = sessionMarkdown(record.meta, record.items);
    assert.match(markdown, /\$0\.0400 · 含 1 个旁路问题/);
    assert.equal(markdown.match(/旁路问题/g)?.length, 1, "only the turn that includes it is marked");
    assert.doesNotMatch(JSON.stringify(record) + markdown, /不该被保存/);
    // A count that is not a positive whole number is not shown.
    let seq = 10;
    for (const bad of [0, -1, 1.5]) {
      f.session.sendUser("再一条");
      f.socket.receive({ type: "turn_end", subtype: "success", costUsd: 0.05, turnCostUsd: 0, sideQuestions: bad, seq: seq++ });
      assert.equal(f.session.items.filter((i) => i.kind === "turn").length, seq - 8, "the turn itself is shown");
      assert.equal(f.session.items.filter((i) => i.kind === "turn").at(-1)!.sideQuestions, undefined, String(bad));
    }
  } finally { await f.cleanup(); }
});

test("/btw alone explains itself; images are refused; a second question waits for the first", async () => {
  const f = await fixture();
  try {
    assert.throws(() => sendSideQuestion(f.session, "/btw", 0), (e: Error) => e.message === SIDE_COMMAND_HELP);
    assert.throws(() => sendSideQuestion(f.session, "/btw   ", 0), (e: Error) => e.message === SIDE_COMMAND_HELP);
    assert.throws(() => sendSideQuestion(f.session, "/btw 看这张图", 1), /不能带图片/);
    assert.throws(() => sendSideQuestion(f.session, `/btw ${"长".repeat(4001)}`, 0), /太长/);
    assert.deepEqual(questions(f.socket), []);
    assert.equal(f.session.aux().side, undefined);
    // Not a side question: an ordinary message, sent as typed.
    for (const text of ["/btwx 问题", "说一下 /btw 问题", "/compact"]) assert.equal(sendSideQuestion(f.session, text, 0), false, text);
    sendSideQuestion(f.session, "/btw 第一个", 0);
    assert.throws(() => sendSideQuestion(f.session, "/btw 第二个", 0), /上一个旁路问题还在回答/);
    assert.equal(questions(f.socket).length, 1);
    assert.equal(f.session.aux().side?.question, "第一个", "the first card is untouched");
  } finally { await f.cleanup(); }
});

test("an older server: no /btw; the text is an ordinary message, and a stray side_answer is ignored", async () => {
  const f = await fixture({ userMessageIds: true });
  try {
    assert.equal(f.session.sideQuestions, false);
    assert.equal(f.session.aux().sideQuestion, undefined);
    assert.equal(sendSideQuestion(f.session, "/btw 这个函数是干嘛的", 0), false, "not intercepted: it is sent as typed, as before");
    assert.equal(sendSideQuestion(f.session, "/btw", 0), false);
    assert.throws(() => f.session.askSide("问题"), /不支持旁路问题/);
    assert.deepEqual(questions(f.socket), []);
    f.socket.receive({ type: "side_answer", id: "00000000-0000-4000-8000-000000000000", done: true, text: "不请自来" });
    assert.equal(f.session.aux().side, undefined);
    const none = await fixture(null); // a server before capabilities
    try { assert.equal(none.session.sideQuestions, false); } finally { await none.cleanup(); }
  } finally { await f.cleanup(); }
});

test("a scheduled task's run neither declares nor offers side questions", async () => {
  const f = await fixture(CAPS, { task: { id: "task-1", title: "夜间检查", prompt: "检查依赖", awayTimeoutMs: 60_000 } });
  try {
    assert.equal(hello(f.socket).capabilities?.sideQuestion, undefined);
    assert.equal(f.session.sideQuestions, false);
    assert.equal(f.session.aux().sideQuestion, undefined);
    assert.equal(sendSideQuestion(f.session, "/btw 问题", 0), false);
    assert.throws(() => f.session.askSide("问题"), /不支持旁路问题/);
    assert.deepEqual(questions(f.socket), []);
  } finally { await f.cleanup(); }
});

test("a reconnect in the middle of an answer ends the card; nothing is asked again and late answers are ignored", async () => {
  const f = await fixture();
  try {
    sendSideQuestion(f.session, "/btw 断线前的问题", 0);
    const first = f.socket;
    const [question] = questions(first);
    first.receive({ type: "side_answer", id: question.id, delta: "一半" });
    first.terminate();
    assert.equal(f.session.status, "reconnecting");
    assert.deepEqual(f.session.aux().side, { id: question.id, question: "断线前的问题", answer: "", state: "error", error: SIDE_DISCONNECTED });
    assert.throws(() => sendSideQuestion(f.session, "/btw 离线时", 0), /还没连上服务器/);
    f.session.reconnectNow();
    const next = f.socket;
    assert.notEqual(next, first);
    next.emit("open");
    assert.equal(hello(next).resume?.sessionId, "test-session-id");
    f.ready(next, "live");
    assert.equal(f.session.status, "ready");
    assert.deepEqual(questions(next), [], "the question is not sent again");
    assert.deepEqual(cancels(next), []);
    // A server that still answered the old question would not be shown.
    next.receive({ type: "side_answer", id: question.id, done: true, text: "迟到的回答" });
    assert.equal(f.session.aux().side?.error, SIDE_DISCONNECTED);
    // The same card can be closed, and a new question works on the new connection.
    f.session.dismissSide();
    assert.deepEqual(cancels(next), [], "nothing to cancel: that question ended with its connection");
    sendSideQuestion(f.session, "/btw 重连后的问题", 0);
    assert.equal(questions(next).length, 1);
    next.receive({ type: "side_answer", id: questions(next)[0].id, done: true, text: "好的" });
    assert.equal(f.session.aux().side?.answer, "好的");
    assert.doesNotMatch(everything(f), /断线前的问题|重连后的问题|好的/);
  } finally { await f.cleanup(); }
});

test("closing the card while it is being answered cancels the question on the server; refusals show why", async () => {
  const f = await fixture();
  try {
    sendSideQuestion(f.session, "/btw 会被关掉", 0);
    const [question] = questions(f.socket);
    f.session.dismissSide();
    assert.equal(f.session.aux().side, undefined);
    assert.deepEqual(cancels(f.socket), [{ type: "side_question_cancel", id: question.id }]);
    f.socket.receive({ type: "side_answer", id: question.id, done: true, text: "已经没人看了" });
    assert.equal(f.session.aux().side, undefined);
    f.session.dismissSide(); // no card: nothing happens
    assert.equal(cancels(f.socket).length, 1);

    const refusal = (answer: object, delta = "半句") => {
      sendSideQuestion(f.session, "/btw 会被拒绝", 0);
      if (delta) f.socket.receive({ type: "side_answer", id: questions(f.socket).at(-1)!.id, delta });
      f.socket.receive({ type: "side_answer", id: questions(f.socket).at(-1)!.id, done: true, ...answer } as never);
      const card = f.session.aux().side!;
      assert.equal(card.state, "error");
      assert.equal(card.answer, "", "half an answer is not shown under an error");
      return card.error!;
    };
    assert.match(refusal({ error: "busy" }, ""), /上一个旁路问题还在回答/);
    assert.match(refusal({ error: "no_answer" }, ""), /想去调用工具.*什么也没有执行.*在主对话里问/);
    assert.match(refusal({ error: "auth_failed", status: 401 }, ""), /拒绝了认证（HTTP 401）/);
    assert.match(refusal({ error: "timeout" }), /等了太久/);
    assert.match(refusal({ error: "a_code_from_the_future" }), /没有拿到回答/);
    assert.match(refusal({ text: "   " }, ""), /没有拿到回答/, "an empty answer is a failure");
    // A question that cannot be sent leaves no card: the composer keeps the text.
    f.session.dismissSide();
    f.socket.online = false;
    assert.throws(() => sendSideQuestion(f.session, "/btw 发不出去", 0), /连接已断开，旁路问题没有发出/);
    assert.equal(f.session.aux().side, undefined);
  } finally { await f.cleanup(); }
});

test("the card lives in memory with the session: gone when it closes, never restored from a saved record", async () => {
  const f = await fixture();
  try {
    f.session.sendUser("第一条消息");
    f.socket.receive({ type: "turn_end", subtype: "success", seq: 2 });
    sendSideQuestion(f.session, "/btw 关闭前的问题", 0);
    f.socket.receive({ type: "side_answer", id: questions(f.socket)[0].id, done: true, text: "关闭前的回答" });
    assert.equal(f.session.aux().side?.state, "done");
    await f.session.close();
    assert.equal(f.session.aux().side, undefined);
    const record = f.saved.at(-1)!;
    assert.doesNotMatch(JSON.stringify(record) + sessionMarkdown(record.meta, record.items), /关闭前的问题|关闭前的回答/);
    // Continued from its saved record: a new session object, with no card.
    const sockets: Socket[] = [];
    const again = new LiveSession({ serverUrl: "ws://unused.invalid", token: "test-placeholder", apiKey: "test-placeholder", model: "test", mode: "ask",
      resume: { ...record, resume: { sessionId: "test-session-id", secret: "test-secret", serverUrl: "ws://unused.invalid" } } }, f.root,
      { item() {}, status() {}, saved() {} }, () => { const socket = new Socket(); sockets.push(socket); return socket as unknown as SessionSocket; });
    try { assert.equal(again.aux().side, undefined); } finally { await again.close(); }
  } finally { await f.cleanup(); }
});

test("the card's own state: a silent server ends it after the client's timeout; long answers are capped", async () => {
  let changes = 0;
  const state = new SideQuestionState(() => { changes++; }, 40);
  const message = state.begin("  问题  ");
  assert.equal(message.text, "问题");
  assert.equal(state.answering, true);
  assert.throws(() => state.begin("另一个"), /上一个旁路问题还在回答/);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(state.view?.state, "error");
  assert.match(state.view!.error!, /等了太久/);
  state.receive({ type: "side_answer", id: message.id, done: true, text: "太晚了" });
  assert.equal(state.view?.state, "error");
  // A finished or failed card is replaced by the next question.
  const next = state.begin("下一个");
  assert.notEqual(next.id, message.id);
  state.receive({ type: "side_answer", id: next.id, delta: "字".repeat(150_000) });
  state.receive({ type: "side_answer", id: next.id, delta: "字".repeat(150_000) });
  assert.equal(state.view!.answer.length, 200_000);
  state.receive({ type: "side_answer", id: next.id, done: true });
  assert.equal(state.view?.state, "done", "without a final text the streamed one is the answer");
  assert.equal(state.dismiss(), undefined);
  assert.equal(state.view, undefined);
  state.disconnected(); // no card: nothing to end
  assert.equal(state.view, undefined);
  assert.ok(changes > 4);
  assert.throws(() => state.begin(""), (e: Error) => e.message === SIDE_COMMAND_HELP);
});
