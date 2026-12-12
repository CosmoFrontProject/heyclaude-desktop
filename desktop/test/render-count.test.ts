// Issue #19: count how many conversation rows re-render for one streamed piece and for one keystroke,
// with the real React DOM renderer on a minimal fake DOM (no browser, no layout).
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";
import type { ChatItem, SessionView, ToolItem } from "../src/shared/types";

const sent: string[] = [];
const queued: string[] = [];
let compressions = 0;
const api = {
  listWorkspaceFiles: async () => Array.from({ length: 5000 }, (_, i) => `src/file-${i}.ts`).concat("README.md"),
  listChanges: async () => [],
  compact: async () => { compressions++; },
  send: async (text: string) => { sent.push(text); },
  queueNext: async (text: string) => { queued.push(text); },
  setMode: async () => {}, interrupt: async () => {}, continueTurn: async () => {}, resendMessage: async () => {},
  getDraft: async () => "", saveDraft: async () => {}, stopCommand: async () => {},
};
const { document } = installFakeDom(api);
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { Conversation } = await import("../src/renderer/src/App");
const { renderStats } = await import("../src/renderer/src/renderStats");

function transcript(turns: number): ChatItem[] {
  const items: ChatItem[] = [];
  for (let t = 0; t < turns; t++) {
    items.push({ kind: "user", id: `u${t}`, text: `第 ${t} 个问题，看看 README.md` });
    items.push({ kind: "tool", id: `r${t}`, name: "read_file", input: { path: "README.md" }, status: "done", result: "# demo", decidedBy: "readonly" });
    items.push({ kind: "tool", id: `g${t}`, name: "grep", input: { pattern: "x" }, status: "done", result: "", decidedBy: "readonly" });
    items.push({ kind: "assistant", id: `a${t}`, text: `回答 ${t}：\n\n- 读了 \`README.md\`\n- **完成**\n\n\`\`\`ts\nconst x = ${t};\n\`\`\`` });
    items.push({ kind: "turn", id: `t${t}`, subtype: "success", durationMs: 1000, costUsd: 0.01 });
  }
  items.push({ kind: "user", id: "u-last", text: "最后一个问题" });
  items.push({ kind: "assistant", id: "a-last", text: "正在回答" });
  return items;
}

const meta = { id: "session-1", localId: "local-1", title: "测试", workspace: "/project", model: "test", createdAt: 1, updatedAt: 1 };
const stable = { onMode() {}, onError() {}, onRestart() {}, setPane() {} };

test("working timer stays separate while each call keeps its own expansion", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const start = Date.now() - 30 * 60_000;
  const user: ChatItem = { kind: "user", id: "user", text: "查看文件", at: start };
  const read: ToolItem = { kind: "tool", id: "read", name: "read_file", status: "running", input: { path: "a.ts" } };
  const done: ToolItem = { ...read, status: "done" };
  const reply: ChatItem = { kind: "assistant", id: "reply", text: "再看另一个文件" };
  const next: ToolItem = { ...read, id: "next", input: { path: "b.ts" } };
  const end: ChatItem = { kind: "turn", id: "end", subtype: "success" };
  const render = (items: ChatItem[], status: SessionView["status"] = "busy", turnStartedAt = start) => React.act(() =>
    root.render(React.createElement(Conversation, { view: { meta, items, status, live: true, aux: { tasks: [], turnStartedAt } }, mode: "auto", pane: null, ...stable })));
  try {
    await render([user]);
    assert.ok(container.querySelector(".working-indicator"));
    assert.equal(container.querySelectorAll(".tool-head").length, 0);
    await render([user, read]);
    await React.act(() => { container.querySelector(".tool-head")!.dispatchEvent(new FakeEvent("click")); });
    assert.equal(container.querySelector(".tool-brief")?.textContent, "a.ts");
    await render([user, done, reply, next]);
    assert.deepEqual(container.querySelectorAll(".tool-head").map(e => e.getAttribute("aria-expanded")), ["true", "false"]);
    await render([user, done, reply, next], "reconnecting");
    assert.equal(container.querySelectorAll(".working-indicator").length, 1);
    await render([user, done, reply, { ...next, status: "done" }, end], "ready");
    assert.equal(container.querySelectorAll(".working-indicator").length, 0);
  } finally { await React.act(() => root.unmount()); }
});

test("one streamed piece re-renders only the last message; a keystroke re-renders no message", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
  let view: SessionView = { meta, items: transcript(20), status: "busy", live: true, aux: { tasks: [], queueMessages: true } };
  const render = () => React.act(() => root.render(React.createElement(Conversation, { view, mode: "auto", pane: null, ...stable })));
  await render();
  // Let the delayed workspace file list arrive (160 ms), so later renders compare like with like.
  await React.act(() => new Promise((r) => setTimeout(r, 250)));
  const rows = view.items.length;
  // 20 finished turns may be skipped while off screen; the turn under way is always laid out.
  assert.equal(container.querySelectorAll(".settled").length, 20);
  assert.equal(container.querySelectorAll('[data-testid="turn-block"]').length, 21);

  // One text_delta: the main process sends the updated row; every other item keeps its object.
  renderStats.items = 0; renderStats.messages = 0; renderStats.operationGroups = 0;
  const last = view.items.at(-1)!;
  view = { ...view, items: [...view.items.slice(0, -1), { ...last, text: (last as { text: string }).text + "，继续" } as ChatItem] };
  let started = performance.now();
  await render();
  const delta = { ...renderStats };
  console.log(`issue #19 render count, one delta in ${rows} rows: items=${delta.items} messages=${delta.messages} operationGroups=${delta.operationGroups} (${(performance.now() - started).toFixed(1)} ms)`);

  // One keystroke in the composer.
  renderStats.items = 0; renderStats.messages = 0; renderStats.operationGroups = 0;
  const input = container.querySelector('[data-testid="composer-input"]') as FakeElement;
  assert.ok(input, "composer is rendered");
  started = performance.now();
  await React.act(async () => { input.value = "你好"; input.dispatchEvent(new FakeEvent("input")); });
  const key = { ...renderStats };
  console.log(`issue #19 render count, one keystroke: items=${key.items} messages=${key.messages} operationGroups=${key.operationGroups} (${(performance.now() - started).toFixed(1)} ms)`);
  assert.equal(input.value, "你好");

  assert.equal(delta.items, 1, "only the streamed row re-renders");
  assert.equal(delta.messages, 1, "only the last message re-renders");
  assert.equal(delta.operationGroups, 0);
  assert.equal(key.items, 0, "typing re-renders no row");
  assert.equal(key.messages, 0);
  assert.equal(key.operationGroups, 0);

  // Sending still works from the composer and clears it. While Claude works, Enter queues for the next turn and
  // ⌘Enter joins the running one (issue #93).
  await React.act(async () => { input.dispatchEvent(new FakeEvent("keydown", { key: "Enter", keyCode: 13, shiftKey: false })); });
  assert.deepEqual(queued, ["你好"]);
  assert.deepEqual(sent, []);
  await React.act(async () => { input.value = "插一句"; input.dispatchEvent(new FakeEvent("input")); });
  await React.act(async () => { input.dispatchEvent(new FakeEvent("keydown", { key: "Enter", keyCode: 13, shiftKey: false, metaKey: true })); });
  assert.deepEqual(sent, ["插一句"]);
  } finally { await React.act(() => root.unmount()); }
});

test("formulas and diagrams in settled replies are not drawn again by a streamed piece or a keystroke", async () => {
  const { Diagrams, createDiagramRenderer } = await import("../src/renderer/src/diagram");
  const { loadMath } = await import("../src/renderer/src/math-loader");
  await loadMath();
  let drawings = 0;
  const renderer = createDiagramRenderer(async () => ({ initialize() {}, render: async (id, text) => { drawings++; return { svg: `<svg id="${id}">${text}</svg>` }; } }),
    { open: () => ({}) as Element, close() {} });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    const items = transcript(6).map((item, i): ChatItem => item.kind === "assistant" && item.id !== "a-last"
      ? { ...item, text: `${item.text}\n\n设 $$x_${i}^2$$：\n\n$$\n\\sum_{k=1}^{${i}} k\n$$\n\n\`\`\`mermaid\ngraph TD\nA-->N${i}\n\`\`\`` } : item);
    let view: SessionView = { meta, items, status: "busy", live: true, aux: { tasks: [], queueMessages: true } };
    const render = () => React.act(() => root.render(React.createElement(Diagrams.Provider, { value: renderer },
      React.createElement(Conversation, { view, mode: "auto", pane: null, ...stable }))));
    await render();
    await React.act(() => new Promise((r) => setTimeout(r, 250)));
    assert.equal(container.querySelectorAll('[data-testid="diagram"]').length, 6);
    assert.equal(container.querySelectorAll(".katex-display").length, 6);
    assert.equal(drawings, 6);

    renderStats.items = 0; renderStats.messages = 0; renderStats.diagrams = 0;
    const last = view.items.at(-1)!;
    view = { ...view, items: [...view.items.slice(0, -1), { ...last, text: (last as { text: string }).text + "，继续" } as ChatItem] };
    await render();
    const input = container.querySelector('[data-testid="composer-input"]') as FakeElement;
    await React.act(async () => { input.value = "你好"; input.dispatchEvent(new FakeEvent("input")); });
    await React.act(() => new Promise((r) => setTimeout(r, 250)));
    assert.deepEqual({ ...renderStats, operationGroups: 0 }, { items: 1, messages: 1, operationGroups: 0, diagrams: 0 });
    assert.equal(drawings, 6);
  } finally { await React.act(() => root.unmount()); }
});

test("small upward scrolls stop following at once; only the bottom or 回到底部 resumes it", async () => {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    let view: SessionView = { meta, items: transcript(3), status: "busy", live: true, aux: { tasks: [] } };
    const render = () => React.act(() => root.render(React.createElement(Conversation, { view, mode: "auto", pane: null, ...stable })));
    const grow = async (px: number) => {
      el.scrollHeight += px;
      const last = view.items.at(-1) as { text: string } & ChatItem;
      view = { ...view, items: [...view.items.slice(0, -1), { ...last, text: last.text + "。" } as ChatItem] };
      await render();
    };
    const scrollBy = async (px: number, how: "wheel" | "scrollbar") => {
      await React.act(async () => {
        if (how === "wheel") el.dispatchEvent(new FakeEvent("wheel", { deltaY: px, bubbles: true }));
        el.scrollTop += px;
        el.dispatchEvent(new FakeEvent("scroll", { bubbles: false }));
      });
    };
    await render();
    const el = container.querySelector(".messages") as FakeElement;
    el.clientHeight = 500;
    await grow(4000);
    const bottom = () => el.scrollHeight - el.clientHeight;
    assert.equal(el.scrollTop, bottom(), "follows new output at first");

    // A trackpad's small steps upward while output keeps arriving: none of them may be undone.
    let pulledBack = 0;
    for (let i = 0; i < 5; i++) {
      await scrollBy(-8, "wheel");
      const reading = el.scrollTop;
      await grow(30);
      if (el.scrollTop !== reading) pulledBack++;
    }
    console.log(`issue #19 follow: ${pulledBack} of 5 small upward wheel steps pulled back to the bottom`);
    assert.equal(pulledBack, 0);
    assert.ok(container.querySelector('[data-testid="back-to-bottom"]'), "offers 回到底部");

    // 回到底部 resumes following.
    await React.act(async () => { (container.querySelector('[data-testid="back-to-bottom"]') as FakeElement).dispatchEvent(new FakeEvent("click")); });
    await grow(30);
    assert.equal(el.scrollTop, bottom());

    // Dragging the scrollbar up a little (no wheel event) is told apart from our own scrolling by the last position.
    await scrollBy(-5, "scrollbar");
    const reading = el.scrollTop;
    await grow(30);
    assert.equal(el.scrollTop, reading, "a 5 px scrollbar drag is the user's");

    // Scrolling back down to the very end resumes following.
    await scrollBy(bottom() - el.scrollTop, "scrollbar");
    await grow(30);
    assert.equal(el.scrollTop, bottom());

    // A row near the end that collapses (content shrinks, the browser clamps scrollTop) does not stop following.
    await React.act(async () => { el.scrollHeight -= 200; el.scrollTop = el.scrollTop; el.dispatchEvent(new FakeEvent("scroll", { bubbles: false })); });
    await grow(30);
    assert.equal(el.scrollTop, bottom());
  } finally { await React.act(() => root.unmount()); }
});

test("issue #20: a session's draft comes back when its conversation opens, and typing is saved after a short pause", async () => {
  const saves: Array<[string, string]> = [];
  Object.assign(api, {
    getDraft: async (id: string) => id === "session-1" ? "上次没发出去的话" : "",
    saveDraft: async (id: string, text: string) => { saves.push([id, text]); },
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    const view: SessionView = { meta, items: transcript(1), status: "ready", live: true, aux: { tasks: [] } };
    await React.act(() => root.render(React.createElement(Conversation, { view, mode: "auto", pane: null, ...stable })));
    await React.act(() => new Promise((r) => setTimeout(r, 30)));
    const input = container.querySelector('[data-testid="composer-input"]') as FakeElement;
    assert.equal(input.value, "上次没发出去的话");
    saves.length = 0;
    await React.act(async () => { input.value = "改过的草稿"; input.dispatchEvent(new FakeEvent("input")); });
    await React.act(async () => { input.value = "改过的草稿。"; input.dispatchEvent(new FakeEvent("input")); });
    assert.deepEqual(saves, [], "debounced");
    await React.act(() => new Promise((r) => setTimeout(r, 400)));
    assert.deepEqual(saves, [["session-1", "改过的草稿。"]], "one save for the burst, under the session's ID");
    await React.act(async () => { input.dispatchEvent(new FakeEvent("keydown", { key: "Enter", keyCode: 13, shiftKey: false })); });
    await React.act(() => new Promise((r) => setTimeout(r, 400)));
    assert.deepEqual(saves.at(-1), ["session-1", ""], "sending clears the saved draft");
    await React.act(async () => { input.value = "切走前没停顿"; input.dispatchEvent(new FakeEvent("input")); });
  } finally { await React.act(() => root.unmount()); }
  assert.deepEqual(saves.at(-1), ["session-1", "切走前没停顿"], "switching away writes what is pending at once");
});

test("Enter on the start page opens the selected server and folder with exactly the typed first message", async () => {
  const { App } = await import("../src/renderer/src/App");
  const firstMessages: unknown[][] = [];
  Object.assign(api, {
    getSettings: async () => ({ mode: "ask", model: "selected-model", selectedConnectionId: "demo", lastWorkspace: "/folder",
      connections: [{ id: "demo", name: "演示", kind: "ssh", host: "fixture.invalid", authMode: "claude-login" }] }),
    listSessions: async () => [], spaceActivity: async () => [], getView: async () => ({ meta: null, items: [], status: "idle", live: false }),
    takeStateWarnings: async () => [], updateStatus: async () => null, remoteState: async () => ({ connectionId: "demo", step: "idle" }),
    onEvent: () => () => {}, newSession: async (...args: unknown[]) => { firstMessages.push(args); },
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  try {
    await React.act(async () => root.render(React.createElement(App)));
    const input = container.querySelector('[data-testid="composer-input"]')!;
    await React.act(async () => { input.value = "第一句话"; input.dispatchEvent(new FakeEvent("input")); });
    await React.act(async () => input.dispatchEvent(new FakeEvent("keydown", { key: "Enter", keyCode: 13 })));
    // No effort saved yet: the start page names the default level (medium) instead of "默认".
    assert.deepEqual(firstMessages, [["/folder", "demo", { text: "第一句话", model: "selected-model", mode: "ask", effort: "medium" }]]);
  } finally { await React.act(() => root.unmount()); }
});

test("the cost popover, turn badge and expiry bar reflect the same session and keep dismissal until the next turn", async (t) => {
  const now = 900_000;
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const turn: Extract<ChatItem, { kind: "turn" }> = { kind: "turn", id: "cache", subtype: "success", at: now - 205_000, contextBefore: 80_000, idleMs: 480_000,
    costUsd: 1, usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 80_000, outputTokens: 0 } };
  const view: SessionView = { live: true, status: "ready", meta, items: [turn], aux: { tasks: [], canCompact: true, context: { usedTokens: 80_000, maxTokens: 200_000 } } };
  let newChats = 0;
  const render = (patch: Partial<SessionView> = {}) => React.act(() => root.render(React.createElement(Conversation, {
    view: { ...view, ...patch }, authMode: "api-key", mode: "auto", pane: null, ...stable, onRestart() { newChats++; },
  })));
  const banner = () => container.querySelector(".cache-expiry");
  const summary = () => container.querySelector('[data-testid="cache-loss-summary"]')!;
  const button = (label: string) => banner()?.querySelectorAll("button").find(b => b.textContent === label);
  const click = (label: string) => React.act(() => { button(label)!.dispatchEvent(new FakeEvent("click")); });
  try {
    await render({ items: [] });
    assert.equal(summary().textContent, "没有丢缓存");
    await render();
    assert.equal(summary().textContent, "丢缓存 1 次 · 重写约 8 万 token · 约多花 $0.92");
    assert.match(summary().getAttribute("title")!, /保温和旁路快问/);
    const badge = container.querySelector(".cache-loss-tag")!;
    assert.equal(badge.textContent, "丢缓存 · 距上一轮 8 分钟");
    assert.match(badge.getAttribute("title")!, /重写约 8 万 token · 约多花 \$0\.92/);
    assert.equal(banner(), null);
    await React.act(() => t.mock.timers.tick(30_000));
    assert.equal(banner()?.getAttribute("role"), "status");
    assert.match(banner()!.textContent, /缓存约 2 分钟后过期.*约 \$1\.00/);
    assert.ok(!banner()!.querySelectorAll("button").includes(document.activeElement as FakeElement));
    await click("压缩上下文");
    await click("新对话");
    assert.equal(compressions, 1);
    assert.equal(newChats, 1);
    await render({ aux: { ...view.aux!, queueAhead: 0 } });
    assert.equal(button("压缩上下文"), undefined);
    await render({ aux: { ...view.aux!, canCompact: false } });
    assert.equal(button("压缩上下文"), undefined);
    await click("×");
    await React.act(() => t.mock.timers.tick(90_000));
    await render();
    assert.equal(banner(), null);
    const items = [turn, { ...turn, id: "next", at: Date.now(), costUsd: undefined }];
    await render({ items });
    await React.act(() => t.mock.timers.tick(300_000));
    assert.match(banner()!.textContent, /缓存已过期.*约 \$1\.00/);
    await render({ live: false, items });
    assert.equal(banner(), null);
    assert.equal(container.querySelectorAll(".cache-loss-tag").length, 2);
  } finally { await React.act(() => root.unmount()); }
});
