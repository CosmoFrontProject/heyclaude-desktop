// `/btw` in the window (real React on the fake DOM): the / menu entry and the card above the composer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";
import type { SessionView, SideCard } from "../src/shared/types";

const dismissed: unknown[] = [];
const copied: string[] = [];
const { document } = installFakeDom({ dismissSideQuestion: async (localId: unknown) => { dismissed.push(localId); } });
Object.defineProperty(globalThis, "navigator", { value: { userAgent: "node", clipboard: { writeText: async (text: string) => { copied.push(text); } } }, configurable: true, writable: true });
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { Composer } = await import("../src/renderer/src/Composer");
const { SideQuestionCard, withSideCommand, SIDE_COST_NOTE } = await import("../src/renderer/src/SideQuestionCard");

const COMMANDS = [{ name: "compact", description: "压缩对话" }, { name: "btw", description: "Claude Code 自己的同名命令" }, { name: "review" }];

test("/btw is in the / menu only where a live session's server answers side questions", () => {
  const offered = withSideCommand(COMMANDS, { live: true, aux: { tasks: [], sideQuestion: true } })!;
  assert.deepEqual(offered.map((c) => c.name), ["btw", "compact", "review"], "first, and only once");
  assert.equal(offered[0].description, "heyClaude · 旁路快问：不进入对话上下文");
  assert.equal(offered[0].argumentHint, "<问题>");
  assert.deepEqual(withSideCommand(undefined, { live: true, aux: { tasks: [], sideQuestion: true } })!.map((c) => c.name), ["btw"]);
  // An older server, a scheduled run (no sideQuestion in aux), a saved conversation, the start page: the list as it was.
  assert.equal(withSideCommand(COMMANDS, { live: true, aux: { tasks: [] } }), COMMANDS);
  assert.equal(withSideCommand(COMMANDS, { live: false, aux: { tasks: [], sideQuestion: true } }), COMMANDS);
  assert.equal(withSideCommand(undefined, { live: true }), undefined);
});

test("the composer offers /btw with its hint, fills it in, and sends the draft through onSend like any other", async () => {
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const sent: string[] = [];
  const render = (view: Partial<SessionView>) => React.act(() => root.render(React.createElement(Composer, {
    view: { meta: null, items: [], live: true, status: "busy", ...view } as SessionView, mode: "ask", files: [], onMode() {},
    onError: (error: unknown) => assert.fail(String(error)), onSend: async (text: string) => { sent.push(text); } })));
  const type = (input: FakeElement, text: string) => React.act(() => {
    input.value = text; Object.assign(input, { selectionStart: text.length, selectionEnd: text.length }); input.dispatchEvent(new FakeEvent("input"));
  });
  const key = (input: FakeElement, name: string) => React.act(async () => { input.dispatchEvent(new FakeEvent("keydown", { key: name, keyCode: name === "Enter" ? 13 : 0, shiftKey: false })); });
  try {
    // Claude is working, and the server queues messages: the composer still sends.
    await render({ aux: { tasks: [], commands: [{ name: "compact", description: "压缩对话" }], sideQuestion: true, queueMessages: true } });
    const input = container.querySelector("textarea") as FakeElement;
    await type(input, "/b");
    const options = () => container.querySelectorAll('[role="option"]');
    assert.equal(options().length, 1);
    assert.match(options()[0].textContent, /^\/btw<问题>heyClaude · 旁路快问：不进入对话上下文$/);
    await key(input, "Enter");
    assert.equal(input.value, "/btw ", "Enter fills the command in; nothing is sent yet");
    assert.deepEqual(sent, []);
    await type(input, "/btw 这个函数是干嘛的");
    assert.equal(container.querySelector('[data-testid="command-picker"]'), null);
    await key(input, "Enter");
    await React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.deepEqual(sent, ["/btw 这个函数是干嘛的"], "the draft goes to the main process, which sends it to the side");
    assert.equal(input.value, "", "the box is cleared");
    // An older server: the menu has Claude Code's commands only.
    await render({ aux: { tasks: [], commands: [{ name: "compact", description: "压缩对话" }], queueMessages: true } });
    await type(input, "/b");
    assert.equal(options().length, 0);
    assert.match(container.querySelector('[data-testid="command-picker"]')!.textContent, /没有匹配的命令/);
  } finally { await React.act(() => root.unmount()); }
});

test("a failed side question puts the text back in the box", async () => {
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const errors: string[] = [];
  try {
    await React.act(() => root.render(React.createElement(Composer, {
      view: { meta: null, items: [], live: true, status: "ready", aux: { tasks: [], sideQuestion: true } } as SessionView, mode: "ask", files: [], onMode() {},
      onError: (error: unknown) => { errors.push(String((error as Error).message)); }, onSend: async () => { throw new Error("上一个旁路问题还在回答，等它结束或关掉它再问。"); } })));
    const input = container.querySelector("textarea") as FakeElement;
    await React.act(() => { input.value = "/btw 第二个问题"; Object.assign(input, { selectionStart: 11, selectionEnd: 11 }); input.dispatchEvent(new FakeEvent("input")); });
    await React.act(async () => { input.dispatchEvent(new FakeEvent("keydown", { key: "Enter", keyCode: 13, shiftKey: false })); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.deepEqual(errors, ["上一个旁路问题还在回答，等它结束或关掉它再问。"]);
    assert.equal(input.value, "/btw 第二个问题");
  } finally { await React.act(() => root.unmount()); }
});

test("the card: question, 正在回答…, the answer as Markdown with 复制 and 关闭; Esc closes it from inside", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const render = (card: SideCard) => React.act(() => root.render(React.createElement(SideQuestionCard, { card, localId: "local-1", onError: (error: unknown) => assert.fail(String(error)) })));
  const byTest = (id: string) => container.querySelector(`[data-testid="${id}"]`);
  try {
    await render({ id: "q1", question: "这个函数是干嘛的", answer: "", state: "answering" });
    assert.equal(byTest("side-question-text")!.textContent, "这个函数是干嘛的");
    assert.match(byTest("side-question")!.textContent, /旁路快问 · 不进入对话上下文/);
    assert.equal(byTest("side-question-answer")!.textContent, "正在回答…");
    assert.equal(byTest("side-question-copy"), null, "nothing to copy yet");
    assert.ok(byTest("side-question-close"), "it can be closed while answering");
    assert.notEqual(document.activeElement, byTest("side-question"), "the card does not take the focus");
    assert.equal(container.querySelector("footer"), null, "no cost note before there is an answer");
    // From a server that streams: what has arrived, still marked as answering.
    await render({ id: "q1", question: "这个函数是干嘛的", answer: "它负责**解析**", state: "answering" });
    assert.match(byTest("side-question-answer")!.textContent, /^它负责解析正在回答…$/);
    // Done: Markdown through the message renderer (raw HTML stays text), 复制 and where the cost goes.
    await render({ id: "q1", question: "这个函数是干嘛的", answer: "它负责**解析**参数。\n\n<script>alert(1)</script>\n\n- 一\n- 二", state: "done" });
    const answer = byTest("side-question-answer")!;
    assert.equal(answer.querySelectorAll("strong")[0]?.textContent, "解析");
    assert.equal(answer.querySelectorAll("li").length, 2);
    assert.equal(answer.querySelectorAll("script").length, 0);
    assert.doesNotMatch(answer.textContent, /正在回答/);
    assert.equal(answer.querySelectorAll(".message-tools").length, 0, "no transcript tools: it is not a message of the conversation");
    // The request is charged to this session and shows up in the next turn's figures: the card says so, with no number
    // (the server gets none for a side question).
    assert.equal(container.querySelector("footer")!.textContent, SIDE_COST_NOTE);
    assert.match(SIDE_COST_NOTE, /计入本会话.*下一轮/);
    assert.doesNotMatch(container.querySelector("footer")!.textContent, /不计入|tokens/);
    await React.act(async () => { byTest("side-question-copy")!.dispatchEvent(new FakeEvent("click")); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.deepEqual(copied, ["它负责**解析**参数。\n\n<script>alert(1)</script>\n\n- 一\n- 二"]);
    assert.equal(byTest("side-question-copy")!.textContent, "已复制");
    // Esc inside the card closes it and goes no further (the window's own Esc is "stop").
    let reachedDocument = 0;
    const listener = () => { reachedDocument++; };
    document.addEventListener("keydown", listener);
    await React.act(() => { byTest("side-question-close")!.dispatchEvent(new FakeEvent("keydown", { key: "Escape", keyCode: 27 })); });
    assert.deepEqual(dismissed, ["local-1"]);
    assert.equal(reachedDocument, 0, "Esc was stopped at the card");
    await React.act(() => { byTest("side-question")!.dispatchEvent(new FakeEvent("keydown", { key: "a", keyCode: 65 })); });
    assert.equal(dismissed.length, 1, "other keys do nothing");
    assert.equal(reachedDocument, 1, "and pass through");
    document.removeEventListener("keydown", listener);
    await React.act(() => { byTest("side-question-close")!.dispatchEvent(new FakeEvent("click")); });
    assert.deepEqual(dismissed, ["local-1", "local-1"]);
    // A refusal: the reason, no answer, nothing to copy.
    await render({ id: "q2", question: "第二个", answer: "", state: "error", error: "连接断开，没有拿到回答" });
    assert.equal(byTest("side-question-answer")!.textContent, "连接断开，没有拿到回答");
    assert.equal(byTest("side-question-copy"), null);
    assert.equal(container.querySelector("footer"), null);
  } finally { await React.act(() => root.unmount()); }
});
