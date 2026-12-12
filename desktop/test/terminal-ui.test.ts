import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";

// "在终端运行" on code blocks in a reply: only shell blocks, only where a terminal can be opened, never automatic.
const { document } = installFakeDom({});
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { renderToStaticMarkup } = await import("react-dom/server");
const { CodeBlock } = await import("../src/renderer/src/Message");
const { TerminalRunner } = await import("../src/renderer/src/terminal-visibility");

const withRunner = (runner: ((code: string) => Promise<void>) | undefined, props: Parameters<typeof CodeBlock>[0]) =>
  React.createElement(TerminalRunner.Provider, { value: runner }, React.createElement(CodeBlock, props));

test("only shell code blocks in a live conversation get the button, and it has no autofocus", () => {
  const runner = async () => {};
  assert.match(renderToStaticMarkup(withRunner(runner, { code: "npm test", language: "bash" })), /data-testid="run-in-terminal"/);
  assert.match(renderToStaticMarkup(withRunner(runner, { code: "ls", language: "ZSH" })), /run-in-terminal/);
  assert.doesNotMatch(renderToStaticMarkup(withRunner(runner, { code: "print(1)", language: "python" })), /run-in-terminal/);
  assert.doesNotMatch(renderToStaticMarkup(withRunner(undefined, { code: "npm test", language: "bash" })), /run-in-terminal/, "saved transcripts: no terminal");
  assert.doesNotMatch(renderToStaticMarkup(withRunner(runner, { code: "npm test", language: "bash", lineNumbers: true })), /run-in-terminal/, "the file viewer is not a reply");
  assert.doesNotMatch(renderToStaticMarkup(withRunner(runner, { code: "npm test", language: "bash" })), /autofocus/i);
});

test("a click hands the block's text to the terminal once; a refusal is shown next to the block", async () => {
  const calls: string[] = [];
  let refuse = false;
  const runner = async (code: string) => { calls.push(code); if (refuse) throw new Error("命令里有控制字符"); };
  const container = document.createElement("div");
  const root = createRoot(container as unknown as Element);
  const click = (el: FakeElement) => React.act(async () => { el.dispatchEvent(new FakeEvent("click")); await Promise.resolve(); });
  try {
    await React.act(() => root.render(withRunner(runner, { code: "git status\n", language: "bash" })));
    assert.deepEqual(calls, [], "nothing happens until the click");
    await click(container.querySelector('[data-testid="run-in-terminal"]')!);
    assert.deepEqual(calls, ["git status\n"]);
    refuse = true;
    await click(container.querySelector('[data-testid="run-in-terminal"]')!);
    assert.match(container.querySelector('[data-testid="run-in-terminal-problem"]')!.textContent, /控制字符/);
  } finally { await React.act(() => root.unmount()); }
});
