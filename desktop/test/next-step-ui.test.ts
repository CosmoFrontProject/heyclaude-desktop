import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";
import type { ChatItem, SessionView, ToolItem } from "../src/shared/types";
import { sessionMarkdown } from "../src/shared/export-markdown";

const sent: unknown[][] = [];
const { document } = installFakeDom({ send: async (...args: unknown[]) => { sent.push(args); } });
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { renderToStaticMarkup } = await import("react-dom/server");
const { Composer } = await import("../src/renderer/src/Composer");
const { NextStepCard, QuestionCard, ReviewSession } = await import("../src/renderer/src/InteractionCard");

test("选项预览使用 Markdown，单选分栏，多选隐藏", async () => {
  for (const multiSelect of [false, true]) {
    const item: ToolItem = { kind: "tool", id: "q", name: "ask_user", status: "awaiting", input: { questions: [{
      header: "配置", question: "选哪项？", multiSelect,
      options: [{ label: "一", preview: "**配置一** <script>demo</script>" }, { label: "二" }],
    }] } };
    const html = renderToStaticMarkup(React.createElement(QuestionCard, { item, live: true, onError() {} }));
    assert.equal(html.includes('class="question-comparison"'), !multiSelect);
    assert.equal(html.includes("<strong>配置一</strong>"), !multiSelect);
    assert.equal(html.includes("<script>"), false);
  }
});

test("空闲空草稿可接受建议，打字再清空不恢复，方向键只编辑", async () => {
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const suggestion = { text: "看看测试结果" };
  const render = (status: SessionView["status"], promptSuggestion = suggestion) => React.act(() =>
    root.render(React.createElement(Composer, { view: { meta: null, items: [], live: true, status, promptSuggestion },
      mode: "ask", files: [], onMode() {}, onError: error => assert.fail(String(error)), onSend: async () => assert.fail("不应发送") })));
  try {
    await render("busy");
    const input = container.querySelector("textarea") as FakeElement;
    assert.notEqual(input.getAttribute("placeholder"), suggestion.text);
    await render("ready");
    assert.equal(input.getAttribute("placeholder"), suggestion.text);
    for (const text of ["自己输入", ""]) {
      await React.act(() => { input.value = text; input.dispatchEvent(new FakeEvent("input")); });
    }
    assert.notEqual(input.getAttribute("placeholder"), suggestion.text);
    await render("ready", { text: "查看下一份" });
    Object.assign(input, { selectionStart: 0, selectionEnd: 0 });
    await React.act(() => { input.dispatchEvent(new FakeEvent("keydown", { key: "ArrowRight", keyCode: 39 })); });
    assert.equal(input.value, "查看下一份");
  } finally { await React.act(() => root.unmount()); }
});

test("历史卡片保留小结、问题和置灰的按钮，关闭只隐藏当前卡片", async () => {
  const card: Extract<ChatItem, { kind: "next_step" }> = { kind: "next_step", id: "card", recap: "已读取两份配置。", ask: "接下来做什么？", actions: [{ label: "验证配置" }] };
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const click = (el: FakeElement) => React.act(() => { el.dispatchEvent(new FakeEvent("click")); });
  try {
    await React.act(() => root.render(React.createElement(ReviewSession.Provider, { value: "local" },
      ...[false, true].map((enabled, i) => React.createElement(NextStepCard, { key: i, card: { ...card, id: "card" + i }, enabled, onError: error => assert.fail(String(error)) })))));
    const [old, newest] = container.querySelectorAll(".next-step");
    assert.ok(old.querySelector(".primary")!.hasAttribute("disabled"));
    await click(newest.querySelector(".primary")!);
    assert.deepEqual(sent, [["验证配置", undefined, "local", "card1"]]);
    await click(old.querySelector(".next-step-close")!);
    assert.equal(container.querySelectorAll(".next-step").length, 1);
    const markdown = sessionMarkdown({ workspace: "/tmp", title: "对话", model: "mock", createdAt: 1, updatedAt: 2 }, [card]);
    assert.ok(markdown.includes(card.recap + "\n\n" + card.ask));
    assert.ok(!markdown.includes("验证配置"));
  } finally { await React.act(() => root.unmount()); }
});
