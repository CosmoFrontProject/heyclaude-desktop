import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";
import { heldLabels, type HeldPeerItem } from "../src/shared/peer-messages";
import type { ChatItem, ToolItem } from "../src/shared/types";

// Issue #67, item 2: with several approval cards pending, a click meant for one card must never decide another.
const decided: unknown[][] = [];
const { document } = installFakeDom({ decidePeerMessage: async (...args: unknown[]) => { decided.push(args); }, decide: async (...args: unknown[]) => { decided.push(args); } });
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { PendingReview, APPROVAL_ARM_MS } = await import("../src/renderer/src/App");
const { ReviewSession } = await import("../src/renderer/src/InteractionCard");

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const card = (id: string, command: string): ToolItem => ({ kind: "tool", id, name: "bash", input: { command }, status: "awaiting" });

async function mount() {
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const render = (items: ChatItem[]) => React.act(() => root.render(React.createElement(ReviewSession.Provider, { value: "local" },
    React.createElement(PendingReview, { items, mode: "bypass", onError: (error: unknown) => assert.fail(String(error)) }))));
  const active = () => container.querySelector('[data-testid="approval-dock-active"]') as FakeElement | null;
  const allow = () => React.act(() => { active()!.querySelector('[data-testid="approval-allow"]')!.dispatchEvent(new FakeEvent("click")); });
  return { container, root, render, active, allow };
}

test("a double click decides only the card the user saw; the next card's buttons wait before accepting clicks", async () => {
  decided.length = 0;
  const dock = await mount();
  try {
    let items = [card("A", "echo first"), card("B", "git push --force origin main")];
    await dock.render(items);
    assert.equal(dock.active()!.getAttribute("data-tool-id"), "A");
    await dock.allow();
    assert.deepEqual(decided, [], "a card that just appeared does not accept a click yet");
    await React.act(() => wait(APPROVAL_ARM_MS + 50));
    await dock.allow();
    assert.deepEqual(decided, [["A", "allow", "local"]]);
    // The main process marks A as decided; B takes the dock under the pointer. The second click of the double click lands now.
    items = [{ ...items[0], status: "running" }, items[1]];
    await dock.render(items);
    assert.equal(dock.active()!.getAttribute("data-tool-id"), "B");
    await dock.allow();
    assert.deepEqual(decided, [["A", "allow", "local"]], "the click aimed at A did not approve B");
    assert.equal(dock.container.querySelector("fieldset")!.getAttribute("data-arming"), "true");
    await React.act(() => wait(APPROVAL_ARM_MS + 50));
    await dock.allow();
    assert.deepEqual(decided, [["A", "allow", "local"], ["B", "allow", "local"]]);
  } finally { await React.act(() => dock.root.unmount()); }
});

test("a card that becomes pending earlier in the conversation queues behind the one on screen", async () => {
  decided.length = 0;
  const dock = await mount();
  try {
    const a = card("A", "echo slow dns"), b = card("B", "echo shown");
    await dock.render([{ ...a, status: "pending" }, b]);
    await React.act(() => wait(APPROVAL_ARM_MS + 50));
    assert.equal(dock.active()!.getAttribute("data-tool-id"), "B");
    await dock.render([a, b]); // A's URL check finished: it is now awaiting and comes first in the conversation
    assert.equal(dock.active()!.getAttribute("data-tool-id"), "B", "the card on screen is not replaced");
    assert.match(dock.container.textContent, /2\/2/);
    await dock.allow();
    assert.deepEqual(decided, [["B", "allow", "local"]], "and it still accepts the click aimed at it");
    // B is withdrawn by the server: A takes the dock and waits before accepting a click.
    await dock.render([a]);
    assert.equal(dock.active()!.getAttribute("data-tool-id"), "A");
    await dock.allow();
    assert.deepEqual(decided, [["B", "allow", "local"]]);
  } finally { await React.act(() => dock.root.unmount()); }
});

test("peer approvals show the full message, recipient and Bypass warning, or the new conversation's assignment", async () => {
  const dock = await mount();
  try {
    for (const action of ["start", "send"] as const) {
      const item: ToolItem = { kind: "tool", id: action, name: action === "send" ? "send_to_session" : "start_session", status: "awaiting",
        input: {}, hardAsk: true, peerApproval: { action, mode: action === "send" ? "bypass" : "acceptEdits",
          title: "目标", workspace: "/example", text: "a".repeat(7900) + "\u202e末尾" } };
      await dock.render([item]);
      const content = dock.active()!.textContent;
      assert.ok(content.includes("目标") && content.includes("/example") && content.includes("a".repeat(7900) + "\\u202e末尾"));
      assert.ok(content.includes(action === "send" ? "直到其中一个结束" : "新对话会自己开始工作"));
      assert.equal(content.includes("等你在那个对话里放行"), action === "send");
      assert.ok(!content.includes("本会话都允许") && document.activeElement === document.body);
    }
  } finally { await React.act(() => dock.root.unmount()); }
});

test("held messages show the complete escaped text and two desktop-only decisions in the armed dock", async () => {
  const dock = await mount();
  const item: HeldPeerItem = { kind: "event", source: "session", id: "held", held: "waiting",
    from: { title: "发送方", id: "other", mode: "acceptEdits" }, text: "a".repeat(7800) + "\u202e末尾" };
  try {
    decided.length = 0;
    await dock.render([item]);
    const card = dock.active()!;
    assert.ok(card.textContent.includes("发送方") && card.textContent.includes("自动编辑") && card.textContent.includes("Bypass"));
    assert.ok(card.textContent.includes("a".repeat(7800) + "\\u202e末尾"));
    assert.ok(document.activeElement === document.body);
    const buttons = card.querySelectorAll("button");
    assert.deepEqual(buttons.map(b => b.textContent), ["放行", "丢弃"]);
    await React.act(() => wait(APPROVAL_ARM_MS + 50));
    for (const key of ["Enter", " ", "a"]) for (const b of buttons) b.dispatchEvent(new FakeEvent("keydown", { key }));
    assert.deepEqual(decided, []);
    await React.act(() => buttons[0].dispatchEvent(new FakeEvent("click")));
    assert.deepEqual(decided, [["held", "release", "local"]]);
    await dock.render([{ ...item, id: "other" }]);
    await React.act(() => wait(APPROVAL_ARM_MS + 50));
    await React.act(() => dock.active()!.querySelectorAll("button")[1].dispatchEvent(new FakeEvent("click")));
    assert.deepEqual(decided.at(-1), ["other", "drop", "local"]);
    const { Transcript } = await import("../src/renderer/mobile/src/views/Transcript");
    const { HeldPeerHistory } = await import("../src/renderer/src/HeldPeerMessage");
    const { sessionMarkdown } = await import("../src/shared/export-markdown");
    for (const held of Object.keys(heldLabels) as (keyof typeof heldLabels)[]) {
      const row = { ...item, held };
      assert.ok(sessionMarkdown({ title: "T", workspace: "W", model: "M", createdAt: 1, updatedAt: 1 }, [row]).includes(heldLabels[held]));
      for (const phone of [false, true]) {
        const meta = { id: "local", title: "T", workspace: "W", model: "M", createdAt: 1, updatedAt: 1 };
        await React.act(() => dock.root.render(phone ? React.createElement(Transcript, {
          view: { key: "local", snapshot: { key: "local", serverId: "server", live: true, status: "ready", meta, items: [row], aux: { tasks: [] } } },
          onError: () => assert.fail(),
        }) : React.createElement(HeldPeerHistory, { item: row })));
        assert.ok(dock.container.textContent.includes(heldLabels[held]));
        assert.equal(dock.container.textContent.includes("请在电脑上处理"), phone && held === "waiting");
        assert.equal(dock.container.querySelectorAll("button").length, 0);
      }
    }
  } finally { await React.act(() => dock.root.unmount()); }
});
