import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveSession, type SessionSocket } from "../src/main/session";
import type { SavedSession, ToolItem } from "../src/shared/types";
import { Socket } from "./session-socket";

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
async function until(predicate: () => boolean) {
  for (let i = 0; i < 1000 && !predicate(); i++) await delay(5);
  assert.ok(predicate(), "session did not settle");
}
async function fixture(t: { after(fn: () => Promise<void>): void }, supportsImages = false) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hc-output-")));
  const socket = new Socket();
  const emitted: ToolItem[] = [];
  const saved: SavedSession[] = [];
  const session = new LiveSession({
    serverUrl: "ws://unused.invalid", token: "fixture", apiKey: "fixture",
    model: "test", mode: "ask",
  }, root, {
    item(item) { if (item.kind === "tool") emitted.push(structuredClone(item)); },
    status() {}, saved(item) { saved.push(structuredClone(item)); },
  }, () => socket as unknown as SessionSocket);
  t.after(async () => { await session.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const ready = (supports = supportsImages) => socket.receive({ type: "ready", sessionId: "fixture", model: "test", secret: "fixture", resumed: false,
    nativeAuto: false, capabilities: supports ? { toolResultContent: true } : undefined });
  ready();
  session.sendUser("检查工作区");
  const item = (id: string) => session.items.find((item): item is ToolItem => item.kind === "tool" && item.id === id);
  return { root, socket, emitted, saved, session, ready, item };
}

test("foreground output goes directly to the UI while running, stays out of saved history and ends once", async (t) => {
  const f = await fixture(t);
  const script = 'console.log("first");const t=setInterval(()=>{if(require("node:fs").existsSync("finish")){clearInterval(t);console.log("last")}},10)';
  f.socket.request({ type: "tool_call", id: "stream", name: "bash", input: { command: `${quote(process.execPath)} -e ${quote(script)}`, timeout_ms: 5000 } });
  await until(() => f.item("stream")?.status === "awaiting");
  f.session.decide("stream", "allow");
  await until(() => f.item("stream")?.liveOutput?.includes("first") === true);
  assert.equal(f.item("stream")?.status, "running");
  assert.equal(f.socket.result("stream"), undefined, "no streaming frames sent over the server protocol");
  f.session.rename("正在检查");
  assert.equal((f.saved.at(-1)!.items.find((item) => item.id === "stream") as ToolItem).liveOutput, undefined);
  await writeFile(path.join(f.root, "finish"), "");
  await until(() => !!f.socket.result("stream"));
  assert.equal(f.item("stream")?.liveOutput, undefined);
  assert.match(f.item("stream")!.result!, /first\nlast\n\[exit 0\]$/);
  assert.equal(f.socket.sent.filter((message) => message.type === "tool_result" && message.id === "stream").length, 1);
  const count = f.emitted.length;
  await delay(100);
  assert.equal(f.emitted.length, count, "no delayed live update after the final result");
});

test("interrupt and close clear the live frame immediately and reject late cleanup frames", async (t) => {
  for (const action of ["interrupt", "close"] as const) {
    const f = await fixture(t);
    const script = 'process.on("SIGTERM",()=>{console.log("cleanup");process.exit(0)});console.log("ready");setInterval(()=>console.log("tick"),10)';
    f.socket.request({ type: "tool_call", id: action, name: "bash", input: { command: `exec ${quote(process.execPath)} -e ${quote(script)}`, timeout_ms: 5000 } });
    await until(() => f.item(action)?.status === "awaiting");
    f.session.decide(action, "allow");
    await until(() => f.item(action)?.liveOutput?.includes("ready") === true);
    const atStop = f.emitted.length;
    const stopping = action === "close" ? f.session.close() : f.session.interrupt();
    assert.equal(f.item(action)?.liveOutput, undefined);
    await stopping;
    await until(() => f.item(action)?.status === "error");
    assert.match(f.item(action)!.result!, /cleanup/);
    assert.match(f.item(action)!.result!, /cancel/i);
    assert.equal(f.item(action)?.liveOutput, undefined);
    await delay(100);
    assert.ok(f.emitted.slice(atStop).every((item) => item.liveOutput === undefined), "late output must not revive the stopped frame");
  }
});

test("image replies use advertised support and display metadata without sending base64 to the renderer", async (t) => {
  const f = await fixture(t, true);
  await writeFile(path.join(f.root, "picture.dat"), png);
  const call = { type: "tool_call" as const, id: "image", name: "read_file" as const, input: { path: "picture.dat" } };
  f.socket.request(call);
  await until(() => !!f.socket.result("image"));
  assert.equal(f.socket.result("image")?.content?.find((block) => block.type === "image")?.data, png.toString("base64"));
  assert.deepEqual(f.item("image")?.resultImages, [{ mimeType: "image/png", width: 1, height: 1 }]);
  assert.doesNotMatch(JSON.stringify(f.emitted), new RegExp(png.toString("base64").slice(0, 30)));
  f.ready(false);
  f.socket.receive(call);
  const replay = f.socket.sent.filter((message) => message.type === "tool_result").at(-1)!;
  assert.equal(replay.content, undefined, "cached image replies are also downgraded after connecting to an old server");
  assert.match(replay.text, /upgrade|support|image/i);
});

test("legacy servers receive an explanatory text result for images", async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.root, "picture.png"), png);
  f.socket.request({ type: "tool_call", id: "legacy-image", name: "read_file", input: { path: "picture.png" } });
  await until(() => !!f.socket.result("legacy-image"));
  assert.equal(f.socket.result("legacy-image")?.content, undefined);
  assert.match(f.socket.result("legacy-image")!.text, /upgrade|support/i);
  assert.deepEqual(f.item("legacy-image")?.resultImages, [{ mimeType: "image/png", width: 1, height: 1 }]);
});

test("expanded output shows only live output while running, then the final result and image dimensions", async () => {
  Object.defineProperty(globalThis, "window", { value: { heyclaude: {} }, configurable: true });
  const { ExecutionOutput, ToolCard } = await import("../src/renderer/src/ToolCard");
  const item: ToolItem = { kind: "tool", id: "stream", name: "bash", input: { command: "echo hi" }, status: "running", liveOutput: "recent <output>", result: "final result" };
  const render = (item: ToolItem) => renderToStaticMarkup(createElement(ExecutionOutput, { item }));
  const running = render(item);
  assert.match(running, /command-live-output/);
  assert.match(running, /recent &lt;output&gt;/);
  assert.doesNotMatch(running, /final result/);
  const done = render({ ...item, status: "done" });
  assert.match(done, /final result/);
  assert.doesNotMatch(done, /recent|command-live-output/);
  assert.match(render({ ...item, name: "read_file", status: "done", resultImages: [{ mimeType: "image/png", width: 32, height: 24 }] }), /图片 32×24/);
  const collapsed = renderToStaticMarkup(createElement(ToolCard, { item, live: true, onError() {} }));
  assert.doesNotMatch(collapsed, /command-live-output|autofocus/i);
});
