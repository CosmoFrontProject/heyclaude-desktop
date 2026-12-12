// Local UI in a session: which preview and window capture calls ask the user, in which mode, and what is sent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Socket } from "./session-socket";
import { LiveSession, type SessionConfig, type SessionSocket } from "../src/main/session";
import type { PreviewFactory, WindowCaptureService } from "../src/main/preview/types";
import { readStoredSettings } from "../src/main/settings-state";
import type { ClientMsg, ToolName } from "../../src/protocol";
import type { ToolItem } from "../src/shared/types";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const PUBLIC_URL = "http://93.184.216.34/game";

async function settle(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(predicate(), "session did not settle");
}

async function fixture(config: Partial<SessionConfig> = {}, options: { nativeAuto?: boolean; services?: boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "heyclaude-preview-"));
  const socket = new Socket();
  const runs: Array<{ name: string; input: Record<string, unknown>; allowPrivateHost?: string }> = [];
  const captured: string[] = [];
  let open = false, auxEvents = 0;
  const preview: PreviewFactory = () => ({
    async run(name, input, opts) {
      runs.push({ name, input, allowPrivateHost: opts?.allowPrivateHost });
      if (name === "preview_open") {
        open = true;
        return { text: "Opened", content: [{ type: "text", text: "Opened" }, { type: "image", data: PNG.toString("base64"), mimeType: "image/png", width: 1, height: 1 }] };
      }
      if (name === "preview_close") open = false;
      return { text: `ran ${name}` };
    },
    state: () => open ? { url: "http://localhost:5173/", host: "localhost:5173" } : undefined,
    show() {},
    close() { open = false; },
  });
  const windowCapture: WindowCaptureService = async (title) => {
    captured.push(title);
    if (title === "missing") return { ok: false, text: "No window title contains \"missing\".", userText: "没有找到标题包含“missing”的窗口。" };
    return { ok: true, capture: { data: PNG, mimeType: "image/png", width: 1, height: 1, title: "My Game — level 1", matches: 2 } };
  };
  const session = new LiveSession({ serverUrl: "ws://unused.invalid", token: "test-placeholder", apiKey: "test-placeholder", model: "test", mode: "ask", localUi: () => ({ enabled: true, autoVerify: true }), ...config }, root,
    { item() {}, status() {}, aux: () => { auxEvents++; }, attention() {}, saved() {} },
    () => socket as unknown as SessionSocket, options.services === false ? {} : { preview, windowCapture });
  socket.emit("open");
  socket.receive({ type: "ready", secret: "test-secret", resumed: false, nativeAuto: !!options.nativeAuto, sessionId: "preview-session", model: "test", capabilities: { toolResultContent: true } });
  if (!config.task) session.sendUser("看看界面"); // a scheduled run starts its own turn
  const call = (id: string, name: ToolName, input: Record<string, unknown>) => socket.receive({ type: "tool_call", id, name, input });
  const item = (id: string) => session.items.find((i): i is ToolItem => i.kind === "tool" && i.id === id);
  return { root, socket, session, runs, captured, call, item, aux: () => auxEvents, async cleanup() { session.close(); await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
}
const hello = (socket: Socket) => socket.sent.find((m): m is Extract<ClientMsg, { type: "hello" }> => m.type === "hello")!;

test("localUi is declared only when the app provides the preview and the window capture", async () => {
  const withServices = await fixture();
  const without = await fixture({}, { services: false });
  try {
    assert.equal(hello(withServices.socket).capabilities?.localUi, true);
    assert.equal(hello(withServices.socket).capabilities?.localUiAutoVerify, true);
    assert.equal(hello(without.socket).capabilities?.localUi, undefined);
    without.call("open", "preview_screenshot", {});
    await settle(() => !!without.socket.result("open"));
    assert.equal(without.socket.result("open")?.isError, true);
    assert.match(without.socket.result("open")!.text, /未提供预览/);
  } finally { await withServices.cleanup(); await without.cleanup(); }
});

test("the settings decide: off means no tools at all, auto-verify off keeps the tools", async () => {
  const off = await fixture({ localUi: () => ({ enabled: false, autoVerify: true }) });
  const onRequest = await fixture({ localUi: () => ({ enabled: true, autoVerify: false }) });
  try {
    assert.equal(hello(off.socket).capabilities?.localUi, undefined);
    assert.equal(hello(off.socket).capabilities?.localUiAutoVerify, undefined);
    // A server that still has the tools from before the switch was turned off gets a refusal, not a window.
    off.call("open", "preview_open", { url: "http://localhost:5173/" });
    await settle(() => !!off.socket.result("open"));
    assert.equal(off.socket.result("open")?.isError, true);
    assert.match(off.socket.result("open")!.text, /turned the preview and window capture tools off/);
    off.call("shot", "window_screenshot", { title: "game" });
    await settle(() => !!off.socket.result("shot"));
    assert.equal(off.socket.result("shot")?.isError, true);
    assert.equal(off.runs.length + off.captured.length, 0);

    assert.equal(hello(onRequest.socket).capabilities?.localUi, true);
    assert.equal(hello(onRequest.socket).capabilities?.localUiAutoVerify, undefined);
    onRequest.call("shot", "preview_screenshot", {});
    await settle(() => !!onRequest.socket.result("shot"));
    assert.equal(onRequest.socket.result("shot")?.text, "ran preview_screenshot");
  } finally { await off.cleanup(); await onRequest.cleanup(); }
});

test("the tools are off unless the settings file turns them on; auto-verify is on unless it says false", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hc-ui-setting-"));
  try {
    const file = path.join(dir, "settings.json");
    assert.deepEqual([readStoredSettings(file).localUi, readStoredSettings(file).localUiAutoVerify], [false, true], "a new install");
    for (const [stored, expected] of [[{}, [false, true]], [{ localUi: true }, [true, true]], [{ localUi: false }, [false, true]], [{ localUi: true, localUiAutoVerify: false }, [true, false]],
      [{ localUi: "yes", localUiAutoVerify: 0 }, [false, true]], [{ localUi: 1 }, [false, true]]] as const) {
      await writeFile(file, JSON.stringify({ mode: "ask", ...stored }));
      const read = readStoredSettings(file);
      assert.deepEqual([read.localUi, read.localUiAutoVerify], expected, JSON.stringify(stored));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a session nobody configured declares nothing", async () => {
  const f = await fixture({ localUi: undefined });
  try {
    assert.equal(hello(f.socket).capabilities?.localUi, undefined);
    assert.equal(hello(f.socket).capabilities?.localUiAutoVerify, undefined);
  } finally { await f.cleanup(); }
});

test("looking at the preview asks nobody, in any mode", async () => {
  for (const mode of ["ask", "acceptEdits", "auto"] as const) {
    const f = await fixture({ mode });
    try {
      for (const name of ["preview_screenshot", "preview_snapshot", "preview_console"] as const) {
        f.call(name, name, {});
        await settle(() => !!f.socket.result(name));
        assert.equal(f.socket.result(name)?.text, `ran ${name}`);
      }
      assert.equal(f.session.needsInput, false);
    } finally { await f.cleanup(); }
  }
});

test("this computer's own addresses open without a question; another private host is asked once per conversation", async () => {
  const f = await fixture({ mode: "auto" }, { nativeAuto: true });
  try {
    for (const [id, url] of [["local", "http://localhost:5173/"], ["ip", "http://127.0.0.1:8000/game"], ["v6", "http://[::1]:3000/"]]) {
      f.call(id, "preview_open", { url });
      await settle(() => !!f.socket.result(id));
      assert.equal(f.session.needsInput, false, url);
      assert.equal(f.socket.result(id)?.content?.[1]?.type, "image");
      // No approval is involved: the preview itself opens loopback (net-policy.ts).
      assert.equal(f.runs.at(-1)?.allowPrivateHost, undefined);
    }
    assert.match(f.session.toolImage("local") ?? "", /^data:image\/png;base64,/);
    assert.deepEqual(f.session.aux().preview, { url: "http://localhost:5173/", host: "localhost:5173" });
    f.call("input", "preview_input", { actions: [{ type: "key", key: "ArrowRight" }] });
    await settle(() => !!f.socket.result("input"));
    assert.equal(f.socket.result("input")?.text, "ran preview_input");

    // A device on the private network: asked even under native Auto, and nothing opens before the answer.
    const before = f.runs.length;
    f.call("lan", "preview_open", { url: "http://192.168.1.5/" });
    await settle(() => f.session.needsInput);
    assert.equal(f.runs.length, before);
    assert.equal(f.item("lan")?.hardAsk, true);
    assert.match(f.item("lan")!.reason!, /预览窗口里打开内网地址 192\.168\.1\.5.*这个对话里.*不再询问/);
    f.session.decide("lan", "deny");
    await settle(() => !!f.socket.result("lan"));
    assert.equal(f.socket.result("lan")?.isError, true);
    assert.equal(f.runs.length, before);
    // A denial is not remembered; an approval is, for the conversation: closing the preview does not end it.
    f.call("lan2", "preview_open", { url: "http://192.168.1.5/" });
    await settle(() => f.session.needsInput);
    f.session.decide("lan2", "allow");
    await settle(() => !!f.socket.result("lan2"));
    assert.deepEqual(f.runs.at(-1), { name: "preview_open", input: { url: "http://192.168.1.5/" }, allowPrivateHost: "192.168.1.5" });
    f.call("close", "preview_close", {});
    await settle(() => !!f.socket.result("close"));
    assert.equal(f.session.aux().preview, undefined);
    f.socket.receive({ type: "turn_end", subtype: "success" });
    f.session.sendUser("再看一次");
    f.call("lan3", "preview_open", { url: "http://192.168.1.5/admin" });
    await settle(() => !!f.socket.result("lan3"));
    assert.equal(f.session.needsInput, false);
    assert.equal(f.runs.at(-1)?.allowPrivateHost, "192.168.1.5");
    // Another host is another question.
    f.call("other", "preview_open", { url: "http://192.168.1.6/" });
    await settle(() => f.session.needsInput);
    assert.equal(f.item("other")?.hardAsk, true);
    f.session.decide("other", "deny");
    await settle(() => !!f.socket.result("other"));
  } finally { await f.cleanup(); }
});

test("a public page opens under native Auto without a question; a very long URL is asked outside it", async () => {
  const auto = await fixture({ mode: "auto" }, { nativeAuto: true });
  const rules = await fixture({ mode: "auto" });
  try {
    auto.call("open", "preview_open", { url: PUBLIC_URL });
    await settle(() => !!auto.socket.result("open"));
    assert.equal(auto.session.needsInput, false);
    assert.equal(auto.runs[0].allowPrivateHost, undefined);

    // 本机规则 (no native Auto): a public page and input are let through, script in the page asks.
    rules.call("open", "preview_open", { url: PUBLIC_URL });
    await settle(() => !!rules.socket.result("open"));
    rules.call("input", "preview_input", { actions: [{ type: "click", x: 1, y: 1 }] });
    await settle(() => !!rules.socket.result("input"));
    assert.equal(rules.session.needsInput, false);
    rules.call("eval", "preview_eval", { expression: "document.title" });
    await settle(() => rules.session.needsInput);
    assert.equal(rules.item("eval")?.hardAsk, false);
    rules.session.decide("eval", "allow");
    await settle(() => !!rules.socket.result("eval"));
    assert.equal(rules.socket.result("eval")?.text, "ran preview_eval");
    rules.call("long", "preview_open", { url: `${PUBLIC_URL}?q=${"a".repeat(400)}` });
    await settle(() => rules.session.needsInput);
    assert.equal(rules.item("long")?.hardAsk, true);
    rules.session.decide("long", "deny");
    await settle(() => !!rules.socket.result("long"));
  } finally { await auto.cleanup(); await rules.cleanup(); }
});

test("ask mode: a local page and a window capture are ordinary requests that a session grant covers", async () => {
  const f = await fixture({ mode: "ask" });
  try {
    f.socket.request({ type: "tool_call", id: "open", name: "preview_open", input: { url: "http://127.0.0.1:8000/" } });
    await settle(() => f.session.needsInput);
    assert.equal(f.item("open")?.hardAsk, false, "asked because the mode asks, not by a hard rule");
    f.session.decide("open", "allow");
    await settle(() => !!f.socket.result("open"));
    assert.equal(f.socket.result("open")?.isError, undefined);
    assert.equal(f.runs.length, 1);
    assert.equal(f.session.needsInput, false);
    f.socket.request({ type: "tool_call", id: "eval", name: "preview_eval", input: { expression: "1" } });
    await settle(() => f.session.needsInput);
    assert.equal(f.item("eval")?.hardAsk, false);
    f.session.decide("eval", "deny");
    await settle(() => !!f.socket.result("eval"));
    assert.equal(f.runs.length, 1);

    // The capture is taken once, for the card; a denied one never leaves the computer.
    f.socket.request({ type: "tool_call", id: "no", name: "window_screenshot", input: { title: "game" } });
    await settle(() => f.session.needsInput);
    assert.equal(f.item("no")?.hardAsk, false);
    assert.deepEqual(f.item("no")?.capture, { title: "My Game — level 1", width: 1, height: 1, matches: 2 });
    assert.equal(f.session.toolImage("no"), `data:image/png;base64,${PNG.toString("base64")}`, "the card shows the picture before it is sent");
    f.session.decide("no", "deny");
    await settle(() => !!f.socket.result("no"));
    assert.equal(f.socket.result("no")?.isError, true);
    assert.equal(f.socket.result("no")?.content, undefined);
    // "本会话都允许" is offered and works; the picture on the card is the one sent.
    f.socket.request({ type: "tool_call", id: "shot", name: "window_screenshot", input: { title: "game" } });
    await settle(() => f.session.needsInput);
    f.session.decide("shot", "always");
    await settle(() => !!f.socket.result("shot"));
    assert.deepEqual(f.socket.result("shot")?.content?.[1], { type: "image", data: PNG.toString("base64"), mimeType: "image/png", width: 1, height: 1 });
    assert.equal(f.socket.permission("shot")?.remember, true);
    assert.deepEqual(f.captured, ["game", "game"], "one capture per call");
    f.socket.receive({ type: "turn_end", subtype: "success" });
    assert.equal(f.session.toolImage("no"), undefined, "a denied picture is dropped when the turn ends");
    assert.ok(f.session.toolImage("shot"), "a picture that was sent stays for its card");
  } finally { await f.cleanup(); }
});

test("Bypass asks for nothing: a private preview opens with that host allowed", async () => {
  const f = await fixture({ mode: "bypass" });
  try {
    f.call("open", "preview_open", { url: "http://localhost:3000/" });
    await settle(() => !!f.socket.result("open"));
    assert.equal(f.session.needsInput, false);
    assert.equal(f.runs[0].allowPrivateHost, "localhost");
    f.call("shot", "window_screenshot", { title: "game" });
    await settle(() => !!f.socket.result("shot"));
    assert.equal(f.socket.result("shot")?.content?.[1]?.type, "image");
  } finally { await f.cleanup(); }
});

test("Auto captures a window without a question, natively or by this computer's rules; an unattended run does not", async () => {
  for (const nativeAuto of [true, false]) {
    const f = await fixture({ mode: "auto" }, { nativeAuto });
    try {
      f.call("shot", "window_screenshot", { title: "game" });
      await settle(() => !!f.socket.result("shot"));
      assert.equal(f.session.needsInput, false);
      const result = f.socket.result("shot")!;
      assert.deepEqual(result.content?.[1], { type: "image", data: PNG.toString("base64"), mimeType: "image/png", width: 1, height: 1 });
      assert.match(result.text, /My Game — level 1.*2 window titles matched/);
      assert.deepEqual(f.captured, ["game"]);
      assert.ok(f.session.toolImage("shot"), "the user can see what was sent");
    } finally { await f.cleanup(); }
  }
  // Nobody is at the computer during a scheduled run: the capture waits for the user and is refused when none comes.
  const task = await fixture({ mode: "auto", task: { id: "schedule", title: "test", prompt: "检查", awayTimeoutMs: 10 } }, { nativeAuto: true });
  try {
    task.call("shot", "window_screenshot", { title: "game" });
    await settle(() => !!task.socket.result("shot"));
    assert.equal(task.socket.result("shot")?.isError, true);
    assert.equal(task.socket.result("shot")?.content, undefined);
    assert.match(task.item("shot")!.reason!, /无人确认/);
  } finally { await task.cleanup(); }
});

test("a window that cannot be found is an error for Claude and a plain line for the user; nobody is asked", async () => {
  const f = await fixture({ mode: "auto" }, { nativeAuto: true });
  try {
    f.call("none", "window_screenshot", { title: "missing" });
    await settle(() => !!f.socket.result("none"));
    assert.equal(f.session.needsInput, false);
    assert.equal(f.socket.result("none")?.isError, true);
    assert.match(f.socket.result("none")!.text, /No window title contains/);
    assert.equal(f.item("none")?.result, "没有找到标题包含“missing”的窗口。");
    assert.equal(f.session.toolImage("none"), undefined);
  } finally { await f.cleanup(); }
});

test("closing the conversation closes its preview", async () => {
  const f = await fixture({ mode: "bypass" });
  try {
    f.call("open", "preview_open", { url: "http://localhost:3000/" });
    await settle(() => !!f.socket.result("open"));
    assert.ok(f.session.aux().preview);
    f.session.close();
    assert.equal(f.session.aux().preview, undefined);
  } finally { await f.cleanup(); }
});
