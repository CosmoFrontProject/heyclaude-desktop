// Issue #21 in the renderer: 编辑重发 / 从这里分叉 under your messages, and images pasted or dropped into the composer.
// The real React DOM renderer on the minimal fake DOM (no browser, no layout); the window itself is covered by ui.e2e.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeEvent, installFakeDom, type FakeElement } from "./fixtures/fake-dom";
import type { ChatItem, SessionView } from "../src/shared/types";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
const calls: { fork: unknown[][]; send: unknown[][]; inspect: number; errors: string[] } = { fork: [], send: [], inspect: 0, errors: [] };
const api = {
  listWorkspaceFiles: async () => ["README.md"], listChanges: async () => [],
  send: async (...args: unknown[]) => { calls.send.push(args); },
  setMode: async () => {}, interrupt: async () => {}, continueTurn: async () => {}, resendMessage: async () => {},
  getDraft: async () => "", saveDraft: async () => {}, stopCommand: async () => {},
  forkSession: async (...args: unknown[]) => { calls.fork.push(args); return { droppedImages: args[2] === "edit" ? 1 : 0 }; },
  inspectImage: async (bytes: Uint8Array) => { calls.inspect++; return { mimeType: "image/png", width: 1, height: 1, bytes: bytes.byteLength }; },
  droppedFilePath: () => "", resolveWorkspacePath: async () => { throw new Error("outside"); },
};
const { document } = installFakeDom(api);
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { renderToStaticMarkup } = await import("react-dom/server");
const { Conversation } = await import("../src/renderer/src/App");
const { Message } = await import("../src/renderer/src/Message");
const { pastedImages, attachmentProblem, isImageFile } = await import("../src/renderer/src/Composer");
const { sessionMarkdown } = await import("../src/shared/export-markdown");
const { MAX_USER_IMAGES, MAX_USER_IMAGE_TOTAL_BYTES } = await import("../../src/limits");

const meta = { id: "session-1", localId: "local-1", title: "测试", workspace: "/project", model: "test", createdAt: 1, updatedAt: 1 };
const items: ChatItem[] = [
  { kind: "user", id: "u1", text: "第一个问题", delivery: "delivered" },
  { kind: "assistant", id: "a1", text: "回答" },
  { kind: "user", id: "u2", text: "没送到的", delivery: "unconfirmed" },
  { kind: "user", id: "u3", text: "继续", delivery: "delivered", continued: true },
];
const file = (name: string, type: string, bytes: Uint8Array) => ({ name, type, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
const click = (el: FakeElement | null) => React.act(async () => { assert.ok(el, "element exists"); el!.dispatchEvent(new FakeEvent("click")); });

async function mount(view: SessionView) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const onError = (e: unknown) => calls.errors.push(String((e as Error)?.message ?? e));
  const notices: string[] = [];
  await React.act(() => root.render(React.createElement(Conversation, { view, mode: "auto", pane: null, onMode() {}, onError, onRestart() {}, setPane() {}, onNotice: (m: string) => notices.push(m) })));
  return { container, root, notices };
}

test("fork actions: only under messages Claude Code received; a popover says what is not carried over; nothing is focused", async () => {
  const { container, root, notices } = await mount({ meta: { ...meta, connectionId: "origin" }, items, status: "ready", live: true, aux: { tasks: [], images: true } });
  try {
    const shells = container.querySelectorAll(".user-msg");
    assert.equal(shells.length, 3);
    assert.ok(shells[0].querySelector('[data-testid="fork-edit"]') && shells[0].querySelector('[data-testid="fork-branch"]'));
    assert.equal(shells[1].querySelector('[data-testid="fork-branch"]'), null, "not for a message that may not have arrived");
    assert.equal(shells[2].querySelector('[data-testid="fork-edit"]'), null, "“继续” is not the user's words: no 编辑");
    assert.ok(shells[2].querySelector('[data-testid="fork-branch"]'));
    const focused = document.activeElement;
    await click(shells[0].querySelector('[data-testid="fork-edit"]') as FakeElement);
    const popover = container.querySelector('[data-testid="fork-popover"]') as FakeElement;
    assert.ok(popover);
    assert.match(popover.textContent ?? "", /文件不会跟着回退[\s\S]*撤销快照、后台任务和工作树状态[\s\S]*恢复凭据各自独立/);
    assert.equal(document.activeElement, focused, "the popover takes no focus");
    assert.deepEqual(calls.fork, [], "opening the popover forks nothing");
    await click(container.querySelector('[data-testid="fork-confirm"]') as FakeElement);
    assert.deepEqual(calls.fork, [["session-1", "u1", "edit", "origin"]]);
    assert.match(notices.join(), /1 张图片没有保存在本机/);
    assert.equal(container.querySelector('[data-testid="fork-popover"]'), null);
  } finally { await React.act(() => root.unmount()); }
  // A saved conversation: only when the server still keeps its transcript.
  for (const resumeAvailable of [false, true]) {
    const saved = await mount({ meta, items, status: "closed", live: false, aux: { tasks: [] }, resumeAvailable });
    try { assert.equal(!!saved.container.querySelector('[data-testid="fork-branch"]'), resumeAvailable); }
    finally { await React.act(() => saved.root.unmount()); }
  }
});

test("composer: a pasted image is attached and sent as bytes; an older server refuses it with a clear message", async () => {
  calls.send = []; calls.errors = [];
  const { container, root } = await mount({ meta, items: items.slice(0, 2), status: "ready", live: true, aux: { tasks: [], images: true } });
  try {
    const input = container.querySelector('[data-testid="composer-input"]') as FakeElement;
    // Plain text on the clipboard wins (copying table cells also carries a picture of them).
    await React.act(async () => { input.dispatchEvent(new FakeEvent("paste", { clipboardData: { types: ["text/plain", "Files"], files: [file("a.png", "image/png", PNG)] } })); });
    assert.equal(container.querySelector('[data-testid="composer-attachments"]'), null);
    await React.act(async () => { input.dispatchEvent(new FakeEvent("paste", { clipboardData: { types: ["Files"], files: [file("截图.png", "image/png", PNG)] } })); });
    assert.equal(container.querySelectorAll(".attachment").length, 1);
    assert.equal(calls.inspect, 1, "the main process checked the bytes first");
    // An image alone can be sent.
    await React.act(async () => { input.dispatchEvent(new FakeEvent("keydown", { key: "Enter", keyCode: 13, shiftKey: false })); });
    assert.equal(calls.send.length, 1);
    const [text, images] = calls.send[0] as [string, Uint8Array[]];
    assert.equal(text, "");
    assert.deepEqual([...images[0]], [...PNG]);
    assert.equal(container.querySelector('[data-testid="composer-attachments"]'), null, "cleared after sending");
    // Dropped from outside the workspace: an image is attached, anything else is refused.
    const composer = container.querySelector(".composer") as FakeElement;
    await React.act(async () => { composer.dispatchEvent(new FakeEvent("drop", { dataTransfer: { types: ["Files"], files: [file("拖入.webp", "", PNG), file("notes.txt", "text/plain", PNG)] } })); });
    assert.equal(container.querySelectorAll(".attachment").length, 1);
    assert.match(calls.errors.join(), /工作区外只能拖入图片/);
  } finally { await React.act(() => root.unmount()); }
  calls.errors = [];
  const old = await mount({ meta, items: items.slice(0, 2), status: "ready", live: true, aux: { tasks: [] } });
  try {
    const input = old.container.querySelector('[data-testid="composer-input"]') as FakeElement;
    await React.act(async () => { input.dispatchEvent(new FakeEvent("paste", { clipboardData: { types: ["Files"], files: [file("a.png", "image/png", PNG)] } })); });
    assert.equal(old.container.querySelector('[data-testid="composer-attachments"]'), null);
    assert.match(calls.errors.join(), /图片没有添加：这个服务器不支持随消息发送图片/);
  } finally { await React.act(() => old.root.unmount()); }
});

test("attachment rules, the image row of a message, and the export keep only type and size", () => {
  assert.deepEqual(pastedImages({ types: ["Files"], files: [file("a.gif", "image/gif", PNG) as unknown as File, file("b.txt", "text/plain", PNG) as unknown as File] }).map((f) => f.name), ["a.gif"]);
  assert.equal(isImageFile({ name: "photo.JPG", type: "" }), true);
  assert.equal(attachmentProblem(Array(MAX_USER_IMAGES).fill({ meta: { bytes: 1 } }), { bytes: 1 }), `一条消息最多带 ${MAX_USER_IMAGES} 张图片`);
  assert.match(attachmentProblem([{ meta: { bytes: MAX_USER_IMAGE_TOTAL_BYTES } }], { bytes: 1 }) ?? "", /加起来最多 7.5 MiB/);
  assert.equal(attachmentProblem([], { bytes: 10 }), undefined);
  const html = renderToStaticMarkup(React.createElement(Message, { text: "看图", role: "user", images: [{ mimeType: "image/png", width: 1280, height: 720 }] }));
  assert.match(html, /图片 1280×720<span>PNG<\/span>/);
  const unsent = renderToStaticMarkup(React.createElement(Message, { text: "", role: "user", images: [{ mimeType: "image/jpeg" }], imagesUnsent: true }));
  assert.match(unsent, /JPEG · 没有发送/);
  assert.doesNotMatch(unsent, /复制/, "nothing to copy in an image-only message");
  const markdown = sessionMarkdown(meta, [{ kind: "user", id: "u", text: "看图", images: [{ mimeType: "image/png", width: 3, height: 4 }] }], 1);
  assert.match(markdown, /（图片 3×4，image\/png，未导出）/);
});

test("memory card lists only online conversations, allows closing idle ones and leaves focus alone", async () => {
  const { MemoryCard } = await import("../src/renderer/src/MemoryCard");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const closed: string[] = [];
  let retries = 0;
  const focused = document.activeElement;
  try {
    const sessions = [{}, { running: true }, { needsInput: true }, { background: true }, { online: false }].map((flags, i) =>
      ({ ...meta, id: "s" + i, title: "记录" + i, online: true, ...flags }));
    await React.act(() => root.render(React.createElement(MemoryCard, {
      numbers: { available: 128 * 1024 ** 2, needed: 600 * 1024 ** 2, limit: 2 * 1024 ** 3 }, sessions,
      onClose: async id => { closed.push(id); }, onRetry: async () => { retries++; }, onError: assert.fail,
    })));
    assert.match(container.textContent, /可用 128 MB.*约需 600 MB（上限 2.0 GB）/);
    assert.equal(document.activeElement, focused);
    assert.deepEqual(closed, []);
    const rows = container.querySelectorAll("li");
    assert.deepEqual(rows.map(row => row.textContent), ["记录0空闲关闭", "记录1运行中", "记录2等你确认", "记录3有后台任务"]);
    await click(rows[0].querySelector("button"));
    await click(container.querySelectorAll("button").at(-1)!);
    assert.deepEqual(closed, ["s0"]);
    assert.equal(retries, 1);
  } finally { await React.act(() => root.unmount()); }
});

test("an image too large to send is shrunk: JPEG when opaque, WebP with transparency, smaller until it fits; GIFs are not", async () => {
  const { fitDecision, fitImage, FIT_MAX_EDGE } = await import("../src/renderer/src/image-fit");
  const { MAX_IMAGE_BYTES, MAX_IMAGE_SOURCE_BYTES } = await import("../../src/limits");
  assert.deepEqual(fitDecision(1000, "image/png", 0), { keep: true });
  assert.deepEqual(fitDecision(MAX_IMAGE_BYTES + 1, "image/png", 0), { target: MAX_IMAGE_BYTES });
  assert.deepEqual(fitDecision(MAX_IMAGE_BYTES, "image/jpeg", MAX_USER_IMAGE_TOTAL_BYTES - 1_000_000), { target: 1_000_000 }, "fits what is left of the message");
  assert.match((fitDecision(MAX_IMAGE_BYTES + 1, "image/gif", 0) as { problem: string }).problem, /动图 GIF 不压缩/);
  assert.match((fitDecision(MAX_IMAGE_SOURCE_BYTES + 1, "image/png", 0) as { problem: string }).problem, /超过 64 MiB/);
  assert.match((fitDecision(2_000_000, "image/png", MAX_USER_IMAGE_TOTAL_BYTES - 1000) as { problem: string }).problem, /加起来最多/);

  // A fake decoder whose output size grows with the pixel count, like a real encoder.
  const encodes: Array<[number, number, string]> = [];
  const loader = (hasAlpha: boolean, width: number, height: number, bytesPerPixel: number) => async () => ({
    width, height, hasAlpha, close: () => {},
    encode: async (w: number, h: number, type: string) => { encodes.push([w, h, type]); return new Blob([new Uint8Array(Math.round(w * h * bytesPerPixel))], { type }); },
  });
  const photo = await fitImage(new Blob(), "image/png", MAX_IMAGE_BYTES, loader(false, 6000, 4000, 0.5));
  assert.equal(photo?.mimeType, "image/jpeg");
  assert.ok(photo!.blob.size <= MAX_IMAGE_BYTES);
  assert.equal(Math.max(encodes[0][0], encodes[0][1]), FIT_MAX_EDGE, "re-encoded at most 4096 px on the long edge");
  encodes.length = 0;
  const shot = await fitImage(new Blob(), "image/png", MAX_IMAGE_BYTES, loader(true, 3000, 2000, 2));
  assert.equal(shot?.mimeType, "image/webp");
  assert.ok(encodes.length > 1 && shot!.blob.size <= MAX_IMAGE_BYTES, "scaled down until it fits");
  assert.equal(await fitImage(new Blob(), "image/png", 10, loader(false, 9000, 9000, 50)), undefined, "gives up after a few tries");
});
