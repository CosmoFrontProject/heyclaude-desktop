// ```mermaid blocks in a reply, with the real React DOM renderer on the fake DOM and a fake mermaid behind the real
// diagram renderer: when a block is drawn (not while it is still being written), how often, what a failure looks
// like, the 源码 / 图表 switch and the system appearance. No browser: the SVG here is the fake's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";

const { document } = installFakeDom({});
const schemeListeners = new Set<() => void>();
const systemScheme = { matches: false,
  addEventListener: (_type: string, fn: () => void) => { schemeListeners.add(fn); },
  removeEventListener: (_type: string, fn: () => void) => { schemeListeners.delete(fn); } };
(globalThis as unknown as { window: { matchMedia: unknown } }).window.matchMedia = () => systemScheme;

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { Message } = await import("../src/renderer/src/Message");
const { Diagrams, DIAGRAM_ID, createDiagramRenderer } = await import("../src/renderer/src/diagram");
const { renderStats } = await import("../src/renderer/src/renderStats");

function setup() {
  const calls: Array<{ text: string; theme: unknown }> = [];
  let theme: unknown;
  const renderer = createDiagramRenderer(async () => ({
    initialize(config) { theme = config.theme; },
    async render(id, text) {
      calls.push({ text, theme });
      if (text.includes("broken")) throw new Error("Parse error on line 2");
      return { svg: `<svg id="${id}" data-theme="${String(theme)}"><style>#${id}{}</style>${text}</svg>` };
    },
  }), { open: () => ({}) as Element, close() {} });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const render = (text: string, streaming = false) => React.act(() => root.render(
    React.createElement(Diagrams.Provider, { value: renderer }, React.createElement(Message, { text, streaming, tools: false }))));
  const wait = (ms: number) => React.act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const drawn = () => container.querySelectorAll('[data-testid="diagram"]') as FakeElement[];
  const click = (testid: string) => React.act(async () => { container.querySelector(`[data-testid="${testid}"]`)!.dispatchEvent(new FakeEvent("click")); });
  return { calls, container, render, wait, drawn, click, unmount: () => React.act(() => root.unmount()) };
}
const code = (container: FakeElement) => container.querySelectorAll(".code-scroll").map((pre) => pre.textContent);

test("a block still being written stays code; once its fence closes it is drawn once, however many pieces follow", async () => {
  const { calls, container, render, wait, drawn, unmount } = setup();
  try {
    const open = "先看流程：\n\n```mermaid\ngraph TD\nA-->B";
    await render(open, true);
    await wait(300);
    assert.equal(calls.length, 0, "an unfinished block is not handed to mermaid");
    assert.equal(drawn().length, 0);
    assert.deepEqual(code(container), ["graph TD\nA-->B"]);
    assert.equal(container.querySelector(".code-toolbar")!.textContent, "mermaid", "an ordinary code block: label and 复制, no switch");

    await render(open + "\nB-->C", true);
    await wait(300);
    assert.equal(calls.length, 0);

    const closed = open + "\nB-->C\n```";
    await render(closed, true);
    assert.equal(calls.length, 0, "not at once: the text has to stand still first");
    // The reply keeps arriving after the block, a piece every 60 ms: the block itself stands still, so it is drawn
    // without waiting for the whole reply to stop.
    for (let i = 1; i <= 6; i++) { await wait(60); await render(`${closed}\n\n${"字".repeat(i)}`, true); }
    assert.deepEqual(calls.map((c) => c.text), ["graph TD\nA-->B\nB-->C"]);
    assert.equal(drawn().length, 1);
    const picture = drawn()[0];
    const svg = picture.innerHTML as string;
    assert.ok(svg.includes("A-->B") && !svg.includes(`id="${DIAGRAM_ID}"`) && /<svg id="[a-z0-9-]+"/.test(svg));
    assert.equal(container.querySelectorAll(".code-scroll").length, 0);

    // More of the reply arrives after the block: the row renders again, the diagram does not.
    renderStats.diagrams = 0; renderStats.messages = 0;
    for (const more of ["\n\n接", "\n\n接着说", "\n\n接着说明。"]) await render(closed + more, true);
    await wait(300);
    assert.equal(renderStats.messages, 3);
    assert.equal(renderStats.diagrams, 0, "the drawn block is not rendered again");
    assert.equal(calls.length, 1);
    assert.equal(drawn()[0], picture, "the same element: not unmounted and built again");
    assert.equal(drawn()[0].innerHTML, svg);

    // The turn ends.
    await render(closed + "\n\n接着说明。", false);
    await wait(50);
    assert.equal(calls.length, 1);
    assert.equal(drawn().length, 1);
  } finally { await unmount(); }
});

test("a piece of text arriving keeps the reply's earlier blocks mounted", async () => {
  const { container, render, unmount } = setup();
  try {
    const head = "说明 **重点** 和 `x`：\n\n1. 第一步\n\n   ```ts\n   const a = 1;\n   ```\n\n正文";
    await render(head, true);
    const before = { block: container.querySelector(".code-block"), item: container.querySelector("li"), strong: container.querySelector("strong") };
    assert.ok(before.block && before.item && before.strong);
    await render(head + "继续。", true);
    await render(head + "继续。\n\n再一段。", true);
    assert.equal(container.querySelector(".code-block"), before.block);
    assert.equal(container.querySelector("li"), before.item);
    assert.equal(container.querySelector("strong"), before.strong);
    assert.equal(container.querySelectorAll("p").at(-1)!.textContent, "再一段。");
  } finally { await unmount(); }
});

test("while a reply arrives, a block that changes again within the pause is drawn once, in its last form", async () => {
  const { calls, render, wait, drawn, unmount } = setup();
  try {
    await render("```mermaid\ngraph TD\nA-->B\n```", true);
    await wait(40);
    await render("```mermaid\ngraph TD\nA-->B\nB-->C\n```", true);
    await wait(300);
    assert.deepEqual(calls.map((c) => c.text), ["graph TD\nA-->B\nB-->C"]);
    assert.equal(drawn().length, 1);
  } finally { await unmount(); }
});

test("a saved reply or a previewed file draws at once, even when its last block has no closing fence", async () => {
  const { calls, render, wait, drawn, unmount } = setup();
  try {
    await render("# 文档\n\n```mermaid\nsequenceDiagram\nA->>B: 你好");
    await wait(20);
    assert.deepEqual(calls.map((c) => c.text), ["sequenceDiagram\nA->>B: 你好"]);
    assert.equal(drawn().length, 1);
  } finally { await unmount(); }
});

test("a diagram mermaid refuses stays an ordinary code block with a short note", async () => {
  const { calls, container, render, wait, drawn, unmount } = setup();
  try {
    await render("```mermaid\ngraph TD\nbroken -->\n```\n\n```mermaid\ngraph TD\nA-->B\n```");
    await wait(20);
    assert.equal(calls.length, 2);
    assert.equal(drawn().length, 1, "the good one after it is drawn");
    assert.deepEqual(code(container), ["graph TD\nbroken -->"]);
    const note = container.querySelector('[data-testid="diagram-problem"]')!;
    assert.equal(note.textContent, "图表画不出来，显示源码");
    assert.equal(note.getAttribute("title"), "Parse error on line 2");
    assert.equal(container.querySelectorAll(".code-toolbar")[0].textContent, "mermaid", "no 源码 / 图表 switch without a diagram");
    assert.equal(container.querySelectorAll('[data-testid="diagram-mode-source"]').length, 1);
    // Rendering the same text again does not ask mermaid again.
    await render("```mermaid\ngraph TD\nbroken -->\n```\n\n```mermaid\ngraph TD\nA-->B\n```\n");
    await wait(20);
    assert.equal(calls.length, 2);
  } finally { await unmount(); }
});

test("源码 / 图表 switches between the picture and its source without drawing again", async () => {
  const { calls, container, render, wait, drawn, click, unmount } = setup();
  try {
    await render("```mermaid\ngraph LR\nX-->Y\n```");
    await wait(20);
    const pressed = () => ["diagram-mode-source", "diagram-mode-diagram"].map((id) => container.querySelector(`[data-testid="${id}"]`)!.getAttribute("aria-pressed"));
    assert.equal(drawn().length, 1);
    assert.deepEqual(pressed(), ["false", "true"]);
    assert.equal(container.querySelector(".code-toolbar")!.textContent, "mermaid源码图表", "label, switch, then the 复制 button (an icon)");
    assert.equal(container.querySelectorAll(".copy-button").length, 1);

    await click("diagram-mode-source");
    assert.equal(drawn().length, 0);
    assert.deepEqual(code(container), ["graph LR\nX-->Y"]);
    assert.deepEqual(pressed(), ["true", "false"]);
    assert.equal(container.querySelectorAll(".copy-button").length, 1);

    await click("diagram-mode-diagram");
    assert.equal(drawn().length, 1);
    assert.equal(calls.length, 1);
  } finally { await unmount(); }
});

test("the same source twice is one drawing shown with two different ids", async () => {
  const { calls, render, wait, drawn, unmount } = setup();
  try {
    const block = "```mermaid\ngraph TD\nA-->B\n```";
    await render(`${block}\n\n再来一次：\n\n${block}`);
    await wait(20);
    assert.equal(calls.length, 1);
    const ids = drawn().map((el) => /<svg id="([^"]+)"/.exec(el.innerHTML as string)![1]);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
    for (const [i, el] of drawn().entries()) assert.ok((el.innerHTML as string).includes(`<style>#${ids[i]}{}</style>`), "styles are scoped to that copy");
  } finally { await unmount(); }
});

test("a change of the system's appearance draws again in the other theme; the old picture stays until then", async () => {
  const { calls, render, wait, drawn, unmount } = setup();
  try {
    systemScheme.matches = false;
    await render("```mermaid\ngraph TD\nA-->B\n```");
    await wait(20);
    assert.deepEqual(calls.map((c) => c.theme), ["neutral"]);
    assert.ok((drawn()[0].innerHTML as string).includes('data-theme="neutral"'));

    systemScheme.matches = true;
    React.act(() => { for (const changed of [...schemeListeners]) changed(); });
    assert.equal(drawn().length, 1, "no flash back to the source while the dark one is drawn");
    await wait(20);
    assert.deepEqual(calls.map((c) => c.theme), ["neutral", "dark"]);
    assert.ok((drawn()[0].innerHTML as string).includes('data-theme="dark"'));

    // Back to light: already drawn.
    systemScheme.matches = false;
    await React.act(async () => { for (const changed of [...schemeListeners]) changed(); });
    await wait(20);
    assert.equal(calls.length, 2);
    assert.ok((drawn()[0].innerHTML as string).includes('data-theme="neutral"'));
  } finally { systemScheme.matches = false; await unmount(); }
});
