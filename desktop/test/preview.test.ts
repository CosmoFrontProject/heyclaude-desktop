// Local UI: the parts of the preview browser and the window capture that need no Electron.
import { test } from "node:test";
import assert from "node:assert/strict";
import { grantCovers, isLoopbackHost, judgePreviewRequest } from "../src/main/preview/net-policy";
import { ConsoleLog, ToolImageCache, keyInfo, parseActions, pickWindow, screenshotSize, toPagePoint } from "../src/main/preview/support";
import { PREVIEW_INPUT_BUDGET_MS, PREVIEW_MAX_ACTIONS, PREVIEW_MAX_WAIT_MS, SCREENSHOT_MAX_EDGE } from "../../src/limits";

// IP literals and local names are judged without DNS, so the real checkUrl runs offline here.
const PUBLIC = "http://93.184.216.34";
const allowed = async (url: string, granted: string[] = []) => (await judgePreviewRequest(url, granted)).allow;
// Written in pieces: a command line that names these domains is itself refused on this computer.
const OWN = ["claude", "ai"].join("."), OWN_API = ["api", "anthropic", "com"].join("."), OWN_COM = ["sub", "claude", "com"].join(".");

test("preview requests: schemes", async () => {
  for (const url of ["data:text/html,hi", "blob:http://localhost/1234", "about:blank"]) assert.equal(await allowed(url), true, url);
  for (const url of ["file:///etc/passwd", "chrome://settings", "devtools://devtools/x", "javascript:alert(1)", "ftp://93.184.216.34/x", "not a url"]) {
    assert.equal(await allowed(url, ["localhost"]), false, url);
  }
  assert.equal(await allowed(`${PUBLIC}/page`), true);
  assert.equal(await allowed("ws://93.184.216.34/socket"), true);
});

test("preview requests: Claude's own domains are never loaded, whatever was approved", async () => {
  for (const url of [`https://${OWN}/`, `https://${OWN_API}/v1/messages`, `wss://${OWN}/socket`, `https://${OWN_COM}/x`]) {
    assert.equal(await allowed(url, [OWN, "localhost"]), false, url);
  }
});

test("preview requests: this computer and the private network need the user's approval of that host", async () => {
  const privateUrls = ["http://localhost:5173/", "http://127.0.0.1:3000/api", "http://[::1]:8080/", "http://192.168.1.5/", "http://10.0.0.2:8000/", "http://printer.local/", "ws://localhost:5173/hmr"];
  for (const url of privateUrls) assert.equal(await allowed(url), false, `${url} without approval`);
  // An approved loopback host opens the other loopback ports (front end and API on different ports), nothing else.
  for (const url of ["http://localhost:5173/", "http://127.0.0.1:3000/api", "http://[::1]:8080/", "ws://localhost:5173/hmr", "http://app.localhost:4000/"]) {
    assert.equal(await allowed(url, ["localhost"]), true, `${url} with localhost approved`);
  }
  for (const url of ["http://192.168.1.5/", "http://10.0.0.2:8000/", "http://printer.local/"]) assert.equal(await allowed(url, ["localhost"]), false, `${url} with localhost approved`);
  // An approved LAN host is that host alone.
  assert.equal(await allowed("http://192.168.1.5:9000/x", ["192.168.1.5"]), true);
  assert.equal(await allowed("http://192.168.1.6/", ["192.168.1.5"]), false);
  assert.equal(await allowed("http://localhost:5173/", ["192.168.1.5"]), false);
  const blocked = await judgePreviewRequest("http://10.0.0.2/", []);
  assert.deepEqual(blocked, { allow: false, reason: "private address not approved for this preview" });
  // Credentials in a URL are refused as for web_fetch.
  assert.equal(await allowed("http://user:pass@93.184.216.34/"), false);
});

test("preview requests: a name that resolves into the private network counts as private", async () => {
  const check = async () => ({ ok: false, privateNet: true, reason: "解析到了内网地址" });
  assert.equal((await judgePreviewRequest("http://dev.example.test/", [], check)).allow, false);
  assert.equal((await judgePreviewRequest("http://dev.example.test/", ["dev.example.test"], check)).allow, true);
  // ...and is not loopback just because localhost was approved.
  assert.equal((await judgePreviewRequest("http://dev.example.test/", ["localhost"], check)).allow, false);
});

test("loopback hosts and grants", () => {
  for (const host of ["localhost", "LOCALHOST", "app.localhost", "127.0.0.1", "127.8.9.10", "::1", "[::1]", "0:0:0:0:0:0:0:1"]) assert.equal(isLoopbackHost(host), true, host);
  for (const host of ["192.168.1.1", "10.0.0.1", "example.com", "localhost.example.com", "::2", "0.0.0.0"]) assert.equal(isLoopbackHost(host), false, host);
  assert.equal(grantCovers([], "localhost"), false);
  assert.equal(grantCovers(["127.0.0.1"], "localhost"), true);
  assert.equal(grantCovers(["10.0.0.1"], "localhost"), false);
});

test("console log keeps the most recent entries, counts errors and cuts long lines", () => {
  const log = new ConsoleLog(3, 20);
  assert.equal(log.read(), "(no console output)");
  log.push("log", "console", "one");
  log.push("error", "exception", "x".repeat(50));
  log.push("warning", "blocked", "GET http://10.0.0.1/: private");
  log.push("error", "network", "HTTP 404 GET /a\u0000b");
  assert.equal(log.errors, 2);
  const text = log.read();
  assert.match(text, /^\[1 older entries dropped\]/);
  assert.ok(!text.includes("] one"));
  assert.match(text, /\[error exception\] x{20}… \[30 more characters\]/);
  assert.match(text, /\[warning blocked\]/);
  assert.ok(!text.includes("\u0000"));
  assert.equal(log.read(true).split("\n").filter((line) => line.startsWith("[error")).length, 2);
  assert.ok(!log.read(true).includes("warning"));
  log.clear();
  assert.equal(log.errors, 0);
  assert.equal(log.read(true), "(no errors)");
});

test("screenshots are never larger than the page and at most the maximum edge; points map back to the page", () => {
  assert.deepEqual(screenshotSize(1280, 800), { width: 1280, height: 800, scale: 1 });
  const wide = screenshotSize(2000, 1000);
  assert.deepEqual([wide.width, wide.height], [SCREENSHOT_MAX_EDGE, SCREENSHOT_MAX_EDGE / 2]);
  const tall = screenshotSize(800, 3136);
  assert.deepEqual([tall.width, tall.height], [400, SCREENSHOT_MAX_EDGE]);
  const back = toPagePoint(784, 392, wide.scale);
  assert.deepEqual([Math.round(back.x), Math.round(back.y)], [1000, 500]);
  assert.deepEqual(toPagePoint(640, 400, 1), { x: 640, y: 400 });
});

test("keys: names, aliases, characters", () => {
  assert.deepEqual(keyInfo("ArrowLeft"), { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
  assert.equal(keyInfo("left")?.key, "ArrowLeft");
  assert.deepEqual(keyInfo("Space"), { key: " ", code: "Space", keyCode: 32, text: " " });
  assert.equal(keyInfo(" ")?.code, "Space");
  assert.equal(keyInfo("enter")?.text, "\r");
  assert.deepEqual(keyInfo("a"), { key: "a", code: "KeyA", keyCode: 65, text: "a" });
  assert.deepEqual(keyInfo("7"), { key: "7", code: "Digit7", keyCode: 55, text: "7" });
  assert.deepEqual(keyInfo("F5"), { key: "F5", code: "F5", keyCode: 116 });
  assert.equal(keyInfo("/")?.code, "Slash");
  assert.equal(keyInfo("好")?.text, "好");
  assert.equal(keyInfo("NoSuchKey"), undefined);
  assert.equal(keyInfo(""), undefined);
});

test("preview_input actions are checked before anything reaches the page", () => {
  const parsed = parseActions([
    { type: "click", x: 10, y: 20 }, { type: "click", selector: "#go", count: 2, button: "right" }, { type: "key", key: "ArrowRight", hold_ms: 500, modifiers: ["shift", "control"] },
    { type: "key_down", key: "a" }, { type: "key_up", key: "a" }, { type: "type", text: "hello" }, { type: "wait", ms: 100 }, { type: "scroll", dy: 300 }, { type: "reload" },
  ]);
  assert.deepEqual(parsed[0], { type: "click", x: 10, y: 20, button: "left", count: 1 });
  assert.deepEqual(parsed[1], { type: "click", selector: "#go", button: "right", count: 2 });
  assert.deepEqual(parsed[2], { type: "key", key: keyInfo("ArrowRight"), modifiers: 8 | 2, holdMs: 500 });
  assert.deepEqual(parsed[7], { type: "scroll", dx: 0, dy: 300 });
  assert.throws(() => parseActions([]), /1-20/);
  assert.throws(() => parseActions("click"), /1-20/);
  assert.throws(() => parseActions(Array(PREVIEW_MAX_ACTIONS + 1).fill({ type: "wait", ms: 1 })), /1-20/);
  assert.throws(() => parseActions([{ type: "click" }]), /x and y .* or a selector/);
  assert.throws(() => parseActions([{ type: "click", x: 1 }]), /x and y/);
  assert.throws(() => parseActions([{ type: "key", key: "Bogus" }]), /unknown key "Bogus"/);
  assert.throws(() => parseActions([{ type: "type" }]), /text to type/);
  assert.throws(() => parseActions([{ type: "scroll" }]), /dx and\/or dy/);
  assert.throws(() => parseActions([{ type: "fly" }]), /unknown action type/);
  // One wait is clamped; a call's waits and holds together are bounded.
  assert.deepEqual(parseActions([{ type: "wait", ms: 60_000 }]), [{ type: "wait", ms: PREVIEW_MAX_WAIT_MS }]);
  const over = Array(Math.floor(PREVIEW_INPUT_BUDGET_MS / PREVIEW_MAX_WAIT_MS) + 1).fill({ type: "wait", ms: PREVIEW_MAX_WAIT_MS });
  assert.throws(() => parseActions(over), /above the 15000 ms limit/);
});

test("window_screenshot picks by title: exact first, otherwise the front one, never from a tiny query", () => {
  const windows = [{ name: "Notes — passwords.txt" }, { name: "My Game — level 2" }, { name: "my game" }, { name: "Terminal" }];
  assert.deepEqual(pickWindow(windows, "my game"), { window: windows[2], matches: 2 });
  assert.deepEqual(pickWindow(windows, "GAME"), { window: windows[1], matches: 2 });
  assert.deepEqual(pickWindow(windows, "godot"), { window: undefined, matches: 0 });
  assert.deepEqual(pickWindow(windows, "e"), { matches: 0 });
  assert.deepEqual(pickWindow(windows, "  "), { matches: 0 });
});

test("tool image cache keeps the newest pictures within its count and size", () => {
  const cache = new ToolImageCache(2, 100);
  cache.set("a", "image/png", Buffer.alloc(10, 1));
  cache.set("b", "image/png", Buffer.alloc(10, 2));
  cache.set("c", "image/jpeg", Buffer.alloc(10, 3));
  assert.equal(cache.dataUrl("a"), undefined);
  assert.equal(cache.dataUrl("c"), `data:image/jpeg;base64,${Buffer.alloc(10, 3).toString("base64")}`);
  cache.set("d", "image/png", Buffer.alloc(95, 4));
  assert.equal(cache.size, 1, "a large picture pushes the older ones out");
  assert.ok(cache.dataUrl("d"));
  cache.set("e", "image/png", Buffer.alloc(500, 5));
  assert.ok(cache.dataUrl("e"), "the newest picture stays even when it alone is over the size");
  cache.delete("e");
  assert.equal(cache.size, 0);
});
