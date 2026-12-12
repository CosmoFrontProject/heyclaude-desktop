import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom } from "./fixtures/fake-dom";
const calls: unknown[][] = [];
const { document } = installFakeDom({ decide: async (...args: unknown[]) => { calls.push(args); } });
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { ApprovalCard } = await import("../src/renderer/mobile/src/views/ApprovalCard");
test("手机审批无自动焦点和快捷键，两端按钮隔开，二级授权需展开", async () => {
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  try {
    await React.act(() => root.render(React.createElement(ApprovalCard, { item: { kind: "tool", id: "i", name: "bash", input: {}, status: "awaiting",
      permission: { id: "p", suggestions: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "bash" }] }] } }, onError: () => assert.fail() })));
    assert.ok(document.activeElement === document.body);
    const buttons = () => container.querySelectorAll("button");
    const find = (label: string) => buttons().find(b => b.textContent === label);
    assert.ok(!find("本会话都允许")); assert.ok(find("拒绝")!.nextSibling !== find("允许"));
    for (const key of ["Enter"," ","a"]) for (const button of buttons()) {
      button.dispatchEvent(new FakeEvent("keydown", { key })); button.dispatchEvent(new FakeEvent("keyup", { key }));
    }
    assert.equal(calls.length, 0);
    await React.act(() => find("更多")!.dispatchEvent(new FakeEvent("click")));
    assert.ok(find("本会话都允许"));
    await React.act(() => { find("允许")!.dispatchEvent(new FakeEvent("click")); find("允许")!.dispatchEvent(new FakeEvent("click")); });
    assert.equal(calls.length, 1);
  } finally { await React.act(() => root.unmount()); }
});
