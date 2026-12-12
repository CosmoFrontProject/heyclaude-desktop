// Local UI through the real Electron app: the preview browser window (open with approval, screenshot, input, script,
// console, network rules, no focus taken, minimised, closed by the user) and the window capture's approval card.
//   npx electron-vite build && npx tsx test/preview.e2e.ts
// Starts its own mock API and local server; temporary HOME and data folder; windows are shown inactive and cannot be
// activated. The window capture uses a fixed test picture (HEYCLAUDE_TEST_WINDOW_CAPTURE): nothing of the real screen
// is read and no screen recording permission is needed.
import { _electron as electron, type Locator } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { startE2EStack } from "./fixtures/e2e-stack";

const require = createRequire(import.meta.url);
const stack = await startE2EStack();
const userData = path.join(stack.root, "userData"), home = path.join(stack.root, "home"), ws = path.join(stack.root, "ws");
for (const dir of [userData, home, ws]) mkdirSync(dir, { recursive: true, mode: 0o700 });

// A second loopback server (the page's "API" on another port) and the page itself: a canvas game.
const apiHits: string[] = [];
const api = http.createServer((req, res) => { apiHits.push(req.url ?? ""); res.setHeader("access-control-allow-origin", "*"); res.end("api ok"); });
api.listen(0, "127.0.0.1");
await once(api, "listening");
const apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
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
const site = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end(game(apiUrl)); });
site.listen(0, "127.0.0.1");
await once(site, "listening");
const siteUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}/`;

writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ connections: [{ id: "first", name: "测试", testLoopback: true, kind: "direct", authMode: "api-key",
  apiBaseUrl: stack.mockUrl, serverUrl: stack.serverUrl }], selectedConnectionId: "first", mode: "auto", lastWorkspace: ws, localUi: true }));
const env = { ...process.env, HOME: home, HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_TEST_LOOPBACK: "1", HEYCLAUDE_TEST_SECRETS: "memory", HEYCLAUDE_TEST_WINDOW_CAPTURE: "1" } as Record<string, string>;
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "HEYCLAUDE_SERVER", "HEYCLAUDE_TOKEN", "ELECTRON_RENDERER_URL"]) delete env[name];
const app = await electron.launch({ executablePath: require("electron"), args: [path.resolve("."), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])], env });
const results: Array<[string, boolean]> = [];
const check = (name: string, ok: boolean, detail = "") => { results.push([name, ok]); console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || !detail ? "" : `\n     ${detail}`}`); };
try {
  const page = await app.firstWindow({ timeout: 20_000 });
  page.setDefaultTimeout(20_000);
  const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
  const flat = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
  const visible = async (l: Locator) => (await l.count()) > 0 && await l.first().isVisible();
  const waitFor = async (what: string, cond: () => Promise<boolean>, ms = 30_000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await page.waitForTimeout(200)) if (await cond().catch(() => false)) return;
    throw new Error(`timed out waiting for ${what}`);
  };
  const idle = async () => (await page.locator(".conn").textContent())?.trim().endsWith("已连接") === true
    && (await tid("interrupt").count()) === 0 && (await tid("send").count()) > 0;
  const replies = () => page.locator(".messages .assistant-msg").count();
  const reply = async () => (await replies()) ? flat(await page.locator(".messages .assistant-msg").last().textContent()) : "";
  /** Send one scripted turn; `onCard` sees every approval card once (and decides it). Returns the final answer. */
  const script = async (steps: unknown[], onCard?: (dock: Locator) => Promise<void>) => {
    await waitFor("idle", idle);
    const before = await replies();
    await tid("composer-input").fill(`SCENARIO_SCRIPT ${JSON.stringify(steps)}`);
    await tid("composer-input").press("Enter");
    const handled = new Set<string>();
    await waitFor("the scripted answer", async () => {
      const dock = tid("approval-dock-active");
      const toolId = await visible(dock) ? await dock.getAttribute("data-tool-id") : null;
      if (toolId && !handled.has(toolId)) { handled.add(toolId); await (onCard ? onCard(dock) : dock.locator('[data-testid="approval-allow"]').click()); }
      return (await replies()) > before && await idle();
    }, 60_000);
    await page.waitForTimeout(300);
    return reply();
  };
  const tool = (name: string, input: Record<string, unknown> = {}) => [`mcp__local__${name}`, input];
  /** The app's windows as the main process sees them. */
  const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => ({ title: w.getTitle(), focused: w.isFocused(), visible: w.isVisible(), minimized: w.isMinimized(), size: w.getContentSize() })));
  const preview = async () => (await windows()).find((w) => w.title.startsWith("预览"));
  /** A pixel of the picture on the last screenshot card, as [r, g, b]. */
  const pixel = (x: number, y: number) => page.locator('[data-testid="tool-image"] img').last().evaluate((img: HTMLImageElement, at) => {
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0);
    return [...ctx.getImageData(at.x, at.y, 1, 1).data].slice(0, 3);
  }, { x, y });
  const openLastCard = async () => { await page.locator(".tool-row, .tool").last().click().catch(() => {}); };

  await page.waitForFunction(() => !!window.heyclaude);
  await page.evaluate(async (server) => {
    await window.heyclaude.saveSettings({ connections: [{ id: "first", name: "测试", testLoopback: true, kind: "direct", authMode: "api-key",
      apiKey: "mock-api-key", apiBaseUrl: server.mockUrl, serverUrl: server.serverUrl, token: server.token }], selectedConnectionId: "first" });
  }, { mockUrl: stack.mockUrl, serverUrl: stack.serverUrl, token: stack.token });
  await page.evaluate((folder) => window.heyclaude.newSession(folder, "first", { text: "你好", mode: "auto", model: "", effort: "high" }), ws);
  await tid("composer-input").waitFor();

  // ---- open: this computer's own address needs no question ----
  let asked = 0;
  let answer = await script([tool("preview_open", { url: siteUrl, width: 800, height: 600 }), "opened: {{last}}"], async (dock) => { asked++; await dock.locator('[data-testid="approval-allow"]').click(); });
  check("a page on this computer opens without asking", asked === 0);
  check("preview_open reports the page, its status and a console error", /Opened http:\/\/127\.0\.0\.1:\d+\/ \(HTTP 200\)/.test(answer) && answer.includes("Title: Test Game") && /Console: \d+ error/.test(answer), answer);
  let win = await preview();
  check("the preview is its own window, titled with the host, at the requested viewport", !!win && win.title.includes("127.0.0.1") && win.size[0] === 800 && win.size[1] === 600, JSON.stringify(win));
  check("neither the preview nor the main window took focus", (await windows()).every((w) => !w.focused), JSON.stringify(await windows()));
  await waitFor("the header marker", async () => visible(tid("preview-badge")));
  check("the header shows the preview with its host", flat(await tid("preview-badge").textContent()).includes("127.0.0.1"));

  // ---- screenshot: the picture Claude got is on the card, and it is the page ----
  answer = await script([tool("preview_screenshot"), "shot: {{last}}"]);
  check("preview_screenshot says its size and the coordinate rule", /Screenshot 800×600 px/.test(answer) && answer.includes("preview_input x/y are pixels of this image"), answer);
  await openLastCard();
  await waitFor("the screenshot on its card", async () => await page.locator('[data-testid="tool-image"] img').last().evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 800));
  const canvasPixel = await pixel(200, 50), bodyPixel = await pixel(700, 500);
  check("the screenshot shows the page's own pixels (red canvas, dark body)", canvasPixel[0] > 240 && canvasPixel[1] < 20 && bodyPixel[0] < 40 && bodyPixel[2] > 30, JSON.stringify([canvasPixel, bodyPixel]));

  // ---- input and script ----
  answer = await script([tool("preview_input", { actions: [{ type: "click", selector: "#hit" }, { type: "click", x: 560, y: 120 }, { type: "key", key: "ArrowRight", hold_ms: 400 },
    { type: "click", selector: "#name" }, { type: "type", text: "claude 你好" }] }), tool("preview_eval", { expression: "({ ...state, name: document.getElementById('name').value })" }), "state: {{last}}"]);
  const state = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1));
  check("clicks by selector and by screenshot coordinates reach the page as trusted events", state.clicks === 2 && state.trusted === true, answer);
  check("a held key moves the game for as long as it is held", state.x > 20 + 4 * 10 && state.keys.includes("ArrowRight"), answer);
  check("typed text lands in the focused field", state.name === "claude 你好", answer);
  check("the page believes it has focus while the window does not", state.focus === true && (await windows()).every((w) => !w.focused), answer);
  check("a loopback API on another port is reachable, an unapproved private address is not", state.api === "api ok" && state.lan === "blocked" && apiHits.includes("/from-game"), answer);

  answer = await script([tool("preview_console"), "console: {{last}}"]);
  check("the console log has the page's error and the blocked request", answer.includes("game error marker") && answer.includes("private address not approved"), answer);
  answer = await script([tool("preview_snapshot"), "snapshot: {{last}}"]);
  check("the snapshot lists the page's controls with selectors and points", answer.includes("Title: Test Game") && answer.includes("selector: #hit") && /button "hit" at 560,120/.test(answer), answer);
  answer = await script([tool("preview_eval", { expression: "nope.nope" }), "error: {{last}}"]);
  check("a script error comes back as the error", answer.includes("ReferenceError"), answer);
  answer = await script([tool("preview_eval", { expression: "location.href='file:///etc/hosts'; new Promise(r => setTimeout(() => r(location.href), 500))" }), "nav: {{last}}"]);
  check("the page cannot be sent to a file: URL", answer.includes(siteUrl) && !answer.includes("file:"), answer);

  // ---- minimised: still works, still no focus ----
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle().startsWith("预览"))?.minimize());
  await page.waitForTimeout(800);
  answer = await script([tool("preview_input", { actions: [{ type: "click", selector: "#hit" }] }), tool("preview_eval", { expression: "state.clicks" }), "minimised: {{last}}"]);
  await openLastCard();
  check("a minimised preview still takes input and screenshots", answer.includes("minimised: 3"), answer);
  check("still nothing took focus", (await windows()).every((w) => !w.focused), JSON.stringify(await windows()));

  // ---- the user closes the window: the preview and its approval are gone ----
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.getTitle().startsWith("预览"))?.close());
  await waitFor("the preview window to close", async () => !(await preview()));
  await waitFor("the header marker to go", async () => !(await visible(tid("preview-badge"))));
  answer = await script([tool("preview_screenshot"), "closed: {{last}}"]);
  check("after the user closes the window the tools say no preview is open", answer.includes("No preview is open"), answer);
  answer = await script([tool("preview_open", { url: siteUrl }), tool("preview_close"), tool("preview_snapshot"), "reopened: {{last}}"], async (dock) => { asked++; await dock.locator('[data-testid="approval-allow"]').click(); });
  check("it reopens without asking, and preview_close closes it", asked === 0 && !(await preview()) && answer.includes("No preview is open"), answer);

  // ---- window capture: Auto does not ask; the picture Claude got is on the card ----
  answer = await script([tool("window_screenshot", { title: "game" }), "captured: {{last}}"], async (dock) => { asked++; await dock.locator('[data-testid="approval-allow"]').click(); });
  check("Auto captures a window without asking and Claude receives it", asked === 0 && answer.includes("Screenshot 64×48 px of the window \"Test Game Window\""), answer);
  await openLastCard();
  await waitFor("the capture on its card", async () => await page.locator('[data-testid="tool-image"] img').last().evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 64 && img.naturalHeight === 48));
  check("the capture is shown on its tool card", true);
  answer = await script([tool("window_screenshot", { title: "no such window" }), "missing: {{last}}"]);
  check("a window that is not found is an error, without other windows' titles", answer.includes("No window title contains") && !answer.includes("Test Game Window"), answer);

  // ---- 每次询问: the card shows the picture before it is sent, and offers the session grant ----
  await waitFor("idle", idle);
  await page.evaluate(() => window.heyclaude.setMode("ask"));
  let captureCard = "", cardImage = [0, 0], offersAlways = false;
  answer = await script([tool("window_screenshot", { title: "game" }), "asked: {{last}}"], async (dock) => {
    captureCard = flat(await dock.textContent());
    await waitFor("the picture on the approval card", async () => await dock.locator('[data-testid="tool-image"] img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0));
    cardImage = await dock.locator('[data-testid="tool-image"] img').evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]);
    offersAlways = await visible(dock.locator('[data-testid="approval-always"]'));
    await dock.locator('[data-testid="approval-allow"]').click();
  });
  check("in 每次询问 the card shows the window title and the picture to be sent, not as a hard rule", captureCard.includes("Test Game Window") && captureCard.includes("批准后发给 Claude 的就是这张图")
    && !captureCard.includes("需要逐次确认") && cardImage[0] === 64 && cardImage[1] === 48, `${captureCard} ${JSON.stringify(cardImage)}`);
  check("the card offers “本会话都允许” for captures", offersAlways, captureCard);
  check("after approval Claude receives the capture", answer.includes("Screenshot 64×48 px of the window \"Test Game Window\""), answer);
  if (process.env.HC_SHOTS_DIR) await page.screenshot({ path: path.join(process.env.HC_SHOTS_DIR, "preview-e2e.png") });
} catch (error) {
  check(`no error (${(error as Error).message})`, false);
  // What was on screen, for whoever reads the failure.
  const page = app.windows()[0];
  if (page) {
    console.log("     screen:", ((await page.locator(".messages").textContent().catch(() => "")) ?? "").replace(/\s+/g, " ").slice(-1500));
    if (process.env.HC_SHOTS_DIR) await page.screenshot({ path: path.join(process.env.HC_SHOTS_DIR, "preview-e2e-failed.png") }).catch(() => {});
  }
} finally {
  await app.close().catch(() => {});
  api.close(); site.close();
  await stack.stop();
}
const failed = results.filter(([, ok]) => !ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
