// Local UI: the real PreviewManager (and the real window capture) run alone in Electron, with no conversation, server
// or model around them. Bundled into one file and started as `electron <folder>` by test/preview-platform.live.ts,
// on this computer or on a Windows machine that has nothing but an Electron binary. It serves its own test page,
// drives the preview through the same calls a session makes, and writes what it saw to HC_HARNESS_OUT as JSON.
import { app, BrowserWindow, nativeImage, screen } from "electron";
import http from "node:http";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { PreviewManager } from "../../src/main/preview/manager";
import { captureWindow } from "../../src/main/preview/window-capture";
import type { ToolResult } from "../../../src/protocol";

const game = (other: string) => `<!doctype html><meta charset="utf-8"><title>Test Game</title>
<body style="margin:0;background:#102030;color:#fff;font:16px sans-serif">
<canvas id="c" width="400" height="300" style="display:block"></canvas>
<button id="hit" style="position:absolute;left:500px;top:100px;width:120px;height:40px">hit</button>
<input id="name" style="position:absolute;left:500px;top:160px;width:160px">
<script>
const state = { x: 20, clicks: 0, keys: [], focus: document.hasFocus(), api: "", lan: "" };
const ctx = c.getContext("2d"), down = {};
addEventListener("keydown", (e) => { down[e.key] = true; state.keys.push(e.key); });
addEventListener("keyup", (e) => { delete down[e.key]; });
hit.onclick = (e) => { state.clicks++; state.trusted = e.isTrusted; };
(function frame() {
  if (down.ArrowRight) state.x += 4;
  ctx.fillStyle = "#ff0000"; ctx.fillRect(0, 0, 400, 300);
  ctx.fillStyle = "#00ff00"; ctx.fillRect(state.x, 140, 20, 20);
  state.focus = document.hasFocus();
  requestAnimationFrame(frame);
})();
console.error("game error marker");
fetch("${other}/from-game").then((r) => r.text()).then((t) => { state.api = t; }, () => { state.api = "failed"; });
fetch("http://10.255.255.1:9/lan").then(() => { state.lan = "reached"; }, () => { state.lan = "blocked"; });
</script>`;

const listen = (handler: http.RequestListener) => new Promise<{ server: http.Server; url: string }>((resolve) => {
  const server = http.createServer(handler);
  server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
});
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Check { name: string; ok: boolean; detail?: string }

async function run() {
  const checks: Check[] = [];
  const info: Record<string, unknown> = { platform: process.platform, arch: process.arch, electron: process.versions.electron };
  const check = (name: string, ok: boolean, detail?: unknown) => checks.push({ name, ok, ...(ok || detail === undefined ? {} : { detail: typeof detail === "string" ? detail : JSON.stringify(detail) }) });
  const apiHits: string[] = [];
  const api = await listen((req, res) => { apiHits.push(req.url ?? ""); res.setHeader("access-control-allow-origin", "*"); res.end("api ok"); });
  const site = await listen((_req, res) => { res.setHeader("content-type", "text/html"); res.end(game(api.url)); });
  // The app's own window, focused like the one a user is typing in: the preview must not take that away.
  const main = new BrowserWindow({ width: 500, height: 300, title: "Harness Main Window" });
  await main.loadURL("data:text/html,<title>Harness Main Window</title><input autofocus>");
  await sleep(800);
  const mainFocusedBefore = main.isFocused();
  info.mainFocusedBefore = mainFocusedBefore;

  let changes = 0;
  const manager = new PreviewManager();
  const preview = manager.create({ title: () => "harness", changed: () => { changes++; } });
  const text = (r: ToolResult) => r.text;
  const image = (r: ToolResult) => r.content?.find((b) => b.type === "image") as Extract<NonNullable<ToolResult["content"]>[number], { type: "image" }> | undefined;
  const previewWindow = () => BrowserWindow.getAllWindows().find((w) => w !== main && !w.isDestroyed());
  try {
    check("nothing is open before preview_open", (await preview.run("preview_screenshot", {})).isError === true && !previewWindow());
    const refused = await preview.run("preview_open", { url: "http://192.168.77.77/" });
    check("a private-network host without the user's approval is refused and opens no window", refused.isError === true && /private address not approved/.test(refused.text) && !previewWindow(), refused.text);
    const file = await preview.run("preview_open", { url: "file:///etc/hosts" });
    check("file: URLs are refused", file.isError === true && /http\(s\) URLs only/.test(file.text), file.text);

    const opened = await preview.run("preview_open", { url: `${site.url}/`, width: 800, height: 600 });
    check("this computer's own address opens without an approval", !opened.isError && /Opened http:\/\/127\.0\.0\.1:\d+\/ \(HTTP 200\)/.test(opened.text) && opened.text.includes("Title: Test Game"), opened.text);
    const win = previewWindow();
    // A screen smaller than the request (a VM's display, a large display scale) gets the largest viewport that fits,
    // and the result says so.
    const viewport = win?.getContentSize() ?? [0, 0];
    const area = win ? screen.getDisplayMatching(win.getBounds()).workAreaSize : { width: 0, height: 0 };
    info.viewport = { asked: [800, 600], got: viewport, workArea: [area.width, area.height] };
    const fits = viewport[0] === 800 && viewport[1] === 600;
    check("the preview is a separate window at the requested viewport, or says the screen has no room for it",
      !!win && (fits ? !opened.text.includes("not the 800×600 asked for") : (area.width < 830 || area.height < 660) && opened.text.includes(`The viewport is ${viewport[0]}×${viewport[1]}, not the 800×600 asked for`)), { ...(info.viewport as object), text: opened.text });
    check("opening the preview did not take focus from the app's window", !win?.isFocused() && main.isFocused() === mainFocusedBefore, { preview: win?.isFocused(), main: main.isFocused(), mainFocusedBefore });
    check("the session is told about the change (for the header marker)", changes > 0 && preview.state()?.host === new URL(site.url).host, preview.state());

    const shot = image(opened);
    info.screenshot = shot && { mimeType: shot.mimeType, width: shot.width, height: shot.height, scaleFactor: win ? screen.getDisplayMatching(win.getBounds()).scaleFactor : undefined };
    const picture = shot && nativeImage.createFromBuffer(Buffer.from(shot.data, "base64"));
    const size = picture?.getSize();
    const pixel = (x: number, y: number) => { const b = picture!.toBitmap(); const at = 4 * (y * size!.width + x); return [b[at + 2], b[at + 1], b[at]]; }; // BGRA
    check("the screenshot is the viewport in CSS pixels, whatever the display scale", !!size && size.width === viewport[0] && size.height === viewport[1] && shot?.width === viewport[0] && shot?.height === viewport[1], { size, viewport });
    if (size) {
      const canvas = pixel(200, 50), body = pixel(size.width - 20, size.height - 20);
      check("the screenshot shows the page's own pixels (red canvas, dark body)", canvas[0] > 240 && canvas[1] < 20 && body[0] < 40 && body[2] > 30, { canvas, body });
    }

    const input = await preview.run("preview_input", { actions: [{ type: "click", selector: "#hit" }, { type: "click", x: 560, y: 120 }, { type: "key", key: "ArrowRight", hold_ms: 400 },
      { type: "click", selector: "#name" }, { type: "type", text: "claude 你好" }] });
    check("preview_input reports what it did and returns a screenshot", !input.isError && /Did: 1\. click/.test(input.text) && !!image(input), input.text);
    const state = JSON.parse(text(await preview.run("preview_eval", { expression: "({ ...state, name: document.getElementById('name').value })" })));
    check("clicks by selector and by screenshot coordinates reach the page as trusted events", state.clicks === 2 && state.trusted === true, state);
    check("a held key moves the game for as long as it is held", state.x > 20 + 4 * 10 && state.keys.includes("ArrowRight"), state);
    check("typed text lands in the focused field", state.name === "claude 你好", state);
    check("the page believes it has focus while the preview window does not", state.focus === true && !previewWindow()?.isFocused(), { pageFocus: state.focus, windowFocused: previewWindow()?.isFocused() });
    check("input did not take focus from the app's window", main.isFocused() === mainFocusedBefore, main.isFocused());
    check("a loopback API on another port is reachable, an unapproved private address is not", state.api === "api ok" && state.lan === "blocked" && apiHits.includes("/from-game"), state);

    const consoleText = text(await preview.run("preview_console", {}));
    check("the console log has the page's error and the blocked request", consoleText.includes("game error marker") && consoleText.includes("private address not approved"), consoleText);
    const snapshot = text(await preview.run("preview_snapshot", {}));
    check("the snapshot lists the page's controls with selectors and points", snapshot.includes("Title: Test Game") && snapshot.includes("selector: #hit") && /button "hit" at 560,120/.test(snapshot), snapshot);
    const failure = await preview.run("preview_eval", { expression: "nope.nope" });
    check("a script error comes back as the error", failure.isError === true && failure.text.includes("ReferenceError"), failure.text);
    const navigated = text(await preview.run("preview_eval", { expression: "location.href='file:///etc/hosts'; new Promise(r => setTimeout(() => r(location.href), 500))" }));
    check("the page cannot be sent to a file: URL", navigated.startsWith(site.url) && !navigated.includes("file:"), navigated);

    previewWindow()?.minimize();
    await sleep(800);
    const minimised = await preview.run("preview_input", { actions: [{ type: "click", selector: "#hit" }] });
    const clicks = text(await preview.run("preview_eval", { expression: "state.clicks" }));
    info.minimised = { reported: previewWindow()?.isMinimized(), clicks, screenshot: !!image(minimised), error: minimised.isError ? minimised.text : undefined };
    check("a minimised preview still takes input and screenshots", clicks === "3" && !!image(minimised) && !minimised.isError, info.minimised);

    previewWindow()?.close(); // the user closing the window
    await sleep(500);
    const closed = await preview.run("preview_screenshot", {});
    check("after the user closes the window the tools say no preview is open", closed.isError === true && closed.text.includes("No preview is open") && preview.state() === undefined, closed.text);
    const reopened = await preview.run("preview_open", { url: `${site.url}/` });
    const closing = await preview.run("preview_close", {});
    check("it reopens, and preview_close closes it", !reopened.isError && closing.text === "Preview closed." && !previewWindow(), `${reopened.text} / ${closing.text}`);

    // The real capture of a native window. It needs a desktop and (on macOS) the screen recording permission, so what
    // happens here is recorded, not judged: the caller decides what this machine should be able to do.
    const capture = await captureWindow("Harness Main").catch((error) => ({ ok: false as const, text: String(error?.message ?? error) }));
    info.windowCapture = capture.ok ? { ok: true, title: capture.capture.title, matches: capture.capture.matches, width: capture.capture.width, height: capture.capture.height, mimeType: capture.capture.mimeType, bytes: capture.capture.data.length }
      : { ok: false, text: capture.text };
  } catch (error) {
    check(`no error (${String((error as Error)?.stack ?? error).slice(0, 600)})`, false);
  }
  manager.closeAll();
  api.server.close(); site.server.close();
  return { info, checks };
}

// HC_HARNESS_SCALE: run as on a display with this scale (Windows at 125% or 150%), where screenshots and click
// coordinates go wrong first.
if (/^[0-9.]+$/.test(process.env.HC_HARNESS_SCALE ?? "")) app.commandLine.appendSwitch("force-device-scale-factor", process.env.HC_HARNESS_SCALE!);

app.whenReady().then(run).then((result) => {
  const out = JSON.stringify(result, null, 1);
  if (process.env.HC_HARNESS_OUT) writeFileSync(process.env.HC_HARNESS_OUT, out);
  else console.log(out);
  app.exit(result.checks.every((c) => c.ok) ? 0 : 1);
}, (error) => {
  if (process.env.HC_HARNESS_OUT) writeFileSync(process.env.HC_HARNESS_OUT, JSON.stringify({ info: {}, checks: [{ name: `harness failed: ${String(error?.stack ?? error)}`, ok: false }] }));
  app.exit(2);
});
