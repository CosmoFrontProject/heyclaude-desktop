// Full UI regression against the scripted mock: every scenario once, through the real Electron app.
//   npx electron-vite build && npx tsx test/ui.e2e.ts
// Issue #23: it starts its own mock API and local server (random loopback ports, stopped by PID at the end),
// gives the app a temporary HOME and data directory, and keeps the test keys in memory (HEYCLAUDE_TEST_SECRETS=memory,
// honoured only together with HEYCLAUDE_USER_DATA), so it needs no keychain and runs in CI under xvfb-run.
// Screenshots: kept on failure or when HC_SHOTS_DIR is set. Exit code 1 on failure.
// The window is shown inactive and never takes focus.
import { _electron as electron, type Dialog, type Locator } from "playwright-core";
import type { RemoteState } from "../src/shared/types";
import { WebSocketServer } from "ws";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { startE2EStack } from "./fixtures/e2e-stack";

const require = createRequire(import.meta.url);
const stack = await startE2EStack();
const second = await startE2EStack().catch(async error => { await stack.stop(); throw error; });
const quotaServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await once(quotaServer, "listening");
let quotaSession = 0, refusedOnce = false, manualCloses = 0;
let holdTurn = false, finishTurn: (() => void) | undefined;
function finishHeldTurn() {
  if (!finishTurn) throw new Error("测试服务器没有等待结束的轮次");
  const reply = finishTurn;
  finishTurn = undefined;
  reply();
}
quotaServer.on("connection", socket => {
  let suggestions = false;
  socket.on("message", bytes => {
    const m = JSON.parse(bytes.toString());
    const send = (frame: unknown) => socket.send(JSON.stringify(frame));
    if (m.type === "hello") {
      suggestions = m.capabilities?.promptSuggestions === true;
      if (refusedOnce) {
        refusedOnce = false;
        send({ type: "error", code: "memory_low", fatal: true, message: "Low memory.",
          memory: { available: 180 * 1024 ** 2, needed: 650 * 1024 ** 2, limit: 2 * 1024 ** 3 } });
        socket.close(4005, "low memory");
        return;
      }
      send({ type: "ready", sessionId: m.resumeTranscript?.sessionId ?? "quota-session-" + ++quotaSession, model: "Sonnet", secret: "offline", resumed: m.resumeTranscript ? "transcript" : false, nativeAuto: false, capabilities: { subscriptionUsage: true, promptSuggestions: suggestions } });
      if (m.capabilities.subscriptionUsage) send({ type: "subscription_usage", usage: {
        plan: { available: true, fetchedAt: Date.now(), windows: [
          { label: "5 小时", percent: 87, resetsAt: Date.now() + 3600000 }, { label: "本周", percent: 42, resetsAt: Date.now() + 86400000 },
          { label: "Sonnet 本周", percent: 35 }], overage: { enabled: false } }, rate: { status: "allowed_warning" } } });
      send({ type: "context_usage", usedTokens: 1200, maxTokens: 10000 });
    } else if (m.type === "transcript_info") {
      send({ type: "transcript_info", sessionId: m.sessionId, available: true });
    } else if (m.type === "close_session") { manualCloses++; socket.close(); }
    else if (m.type === "user_message") {
      const reply = () => {
        send({ type: "text_delta", text: "已收到。" });
        send({ type: "turn_end", subtype: "success" });
        if (suggestions && m.text === "检查订阅用量") send({ type: "prompt_suggestion", text: "查看用量明细" });
      };
      if (holdTurn) { holdTurn = false; finishTurn = reply; }
      else reply();
    }
  });
});
const stopStacks = () => { for (const socket of quotaServer.clients) socket.terminate(); quotaServer.close(); return Promise.all([stack.stop(), second.stop()]); };
const shots = process.env.HC_SHOTS_DIR ? path.resolve(process.env.HC_SHOTS_DIR) : mkdtempSync(path.join(os.tmpdir(), "hc-shots-"));
mkdirSync(shots, { recursive: true });
const userData = path.join(stack.root, "userData");
const home = path.join(stack.root, "home");
const ws = path.join(stack.root, "ws");
for (const dir of [userData, home, ws]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(path.join(ws, "README.md"), "# demo\n\nSee `b.py`.\n");
// Formulas and a diagram for the Markdown preview (the reply's come from SCENARIO_RICH).
writeFileSync(path.join(ws, "rich.md"), ["# 预览", "", "欧拉公式 $$e^{i\\pi}+1=0$$，价格 $5 不是公式。", "", "$$", "\\frac{a}{b}", "$$", "",
  "```mermaid", "sequenceDiagram", "  用户->>应用: 打开文件", "  应用-->>用户: 显示预览", "```", ""].join("\n"));
writeFileSync(path.join(ws, "a.txt"), "hello\n");
writeFileSync(path.join(ws, "b.py"), "x = 1\nprint(x)\n");
writeFileSync(path.join(ws, "demo.ts"), "export const answer = 42;\nanswer;\n");
writeFileSync(path.join(ws, "demo.ipynb"), JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [
  { id: "demo-code", cell_type: "code", metadata: {}, source: ["x = 1\n", "print(x)\n"], execution_count: 1, outputs: [{ output_type: "stream", name: "stdout", text: ["1\n"] }] }] }));
const git = (...a: string[]) => execFileSync("git", ["-C", ws, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { stdio: "pipe", env: { ...process.env, HOME: home } });
git("init", "-q"); git("add", "."); git("commit", "-qm", "init");
const profiles = [stack, second].map((server, i) => ({ id: i ? "second" : "first", name: i ? "测试乙" : "测试甲",
  testLoopback: true as const, kind: "direct" as const, authMode: "api-key" as const, apiBaseUrl: server.mockUrl, serverUrl: server.serverUrl }));
writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ connections: [...profiles, { id: "removed", name: "已停用", kind: "direct", authMode: "api-key", serverUrl: "ws://127.0.0.1:9", apiBaseUrl: stack.mockUrl }], selectedConnectionId: "first", mode: "auto", lastWorkspace: ws }));
mkdirSync(path.join(userData, "sessions"));
for (const owner of ["first", "second", "removed"]) {
  const id = "history-" + owner;
  const meta = { id, connectionId: owner, title: "旧会话 " + owner, workspace: ws, createdAt: 1, updatedAt: 1 };
  writeFileSync(path.join(userData, "sessions", id + ".json"), JSON.stringify({ meta, items: owner === "removed" ? [{ kind: "assistant", id: "links", text: "[服务页面](https://docs.claude.com/) [项目页面](https://example.org/)" }] : [] }));
}
writeFileSync(path.join(userData, "schedules.json"), JSON.stringify({ tasks: profiles.map(p => ({
  id: p.id, title: "旧任务 " + p.id, workspace: ws, connectionId: p.id, prompt: "检查", enabled: false,
  schedule: { type: "once", at: Date.now() + 86400000 }, mode: "ask"
})) }));
// A local-only login space with several recent projects and a fork for the reference screenshots.
const quotaHistory = path.join(userData, "servers", "quota-test", "sessions");
mkdirSync(quotaHistory, { recursive: true });
const quotaFolders = ["熵研究", "开发工具", "读书笔记"].map(name => path.join(stack.root, name));
for (const dir of quotaFolders) mkdirSync(dir);
const titles = ["采样与熵的变化", "审阅实验对照", "复核对照结果", "整理工作区", "检查更新流程", "论文阅读笔记"];
for (const [i, title] of titles.entries()) {
  const id = "quota-history-" + i;
  const meta = { id, title, workspace: quotaFolders[i < 3 ? 0 : i < 5 ? 1 : 2], connectionId: "quota-test", createdAt: 1,
    updatedAt: Date.now() - (i + 1) * 60000, ...(i === 2 ? { forkedFrom: { id: "quota-history-1", title: titles[1] } } : {}) };
  writeFileSync(path.join(quotaHistory, id + ".json"), JSON.stringify({ meta, items: [] }));
}
const secondDir = path.join(userData, "servers", "second");
const env = { ...process.env, HOME: home, HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_TEST_LOOPBACK: "1", HEYCLAUDE_TEST_SECRETS: "memory", HEYCLAUDE_AWAY_TIMEOUT_MS: "8000" } as Record<string, string>;
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "HEYCLAUDE_SERVER", "HEYCLAUDE_TOKEN", "ELECTRON_RENDERER_URL"]) delete env[name];
// macOS: Chromium's own storage must not reach for the user's keychain under the temporary HOME.
const launch = (extra: Record<string, string> = {}) => electron.launch({ executablePath: require("electron"), args: [path.resolve("."), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])], env: { ...env, ...extra } });
let app = await launch()
  .catch(async (error) => { await stopStacks(); throw error; });
let page = await app.firstWindow({ timeout: 20_000 });
page.setDefaultTimeout(15_000);
async function seedProfiles() {
  await page.waitForFunction(() => !!window.heyclaude);
  await page.evaluate(async profiles => {
    await window.heyclaude.saveSettings({ connections: profiles.map(p => ({ ...p, testLoopback: true, kind: "direct", authMode: "api-key", apiKey: "mock-api-key" })), selectedConnectionId: "first" });
  }, [stack, second].map((server, i) => ({ id: i ? "second" : "first", name: i ? "测试乙" : "测试甲",
    apiBaseUrl: server.mockUrl, serverUrl: server.serverUrl, token: server.token })));
}
try { await seedProfiles(); } catch (error) {
  await app.close().catch(() => {});
  await stopStacks();
  throw error;
}
const errors: string[] = [];
function watchErrors() {
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
}
watchErrors();

const log = (s: string) => console.log(`[${new Date().toLocaleTimeString()}] ${s}`);
const shot = async (n: string) => { await page.screenshot({ path: path.join(shots, `ui-${n}.png`) }); };
const flat = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
// Idle = the composer offers "send", not "interrupt" (status dots also appear in the sidebar and header).
const idle = async () => !await page.locator('[data-testid="resuming"]').count() && (await page.locator(".conn").textContent())?.trim().endsWith("已连接") === true
  && (await page.locator('[data-testid="interrupt"]').count()) === 0 && (await page.locator('[data-testid="send"]').count()) > 0;
const settingsPage = (name: string) => page.getByRole("tab", { name, exact: true }).click();
const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
const replies = () => page.locator(".messages .assistant-msg").count();
const reply = async () => (await replies()) ? flat(await page.locator(".messages .assistant-msg").last().textContent()) : "";
const visible = async (l: Locator) => (await l.count()) > 0 && await l.first().isVisible();
async function waitFor(what: string, cond: () => Promise<boolean>, ms = 30_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await cond()) return; await page.waitForTimeout(200); }
  throw new Error(`timed out waiting for ${what}`);
}
const results: Array<[string, boolean, string]> = [];
const check = (name: string, ok: boolean, detail = "") => { results.push([name, ok, detail]); log(`${ok ? "PASS" : "FAIL"} ${name}`); };
async function send(text: string) {
  await waitFor("idle", idle);
  await tid("composer-input").fill(text);
  await tid("composer-input").press("Enter");
}
async function turn(text: string, opts: { onDock?: (dock: Locator) => Promise<void>; until?: (r: string) => boolean; ms?: number } = {}) {
  const n = await replies();
  await send(text);
  const handled = new Set<string>();
  await waitFor("scripted reply", async () => {
    const toolId = await visible(tid("approval-dock-active")) ? await tid("approval-dock-active").getAttribute("data-tool-id") : null;
    if (opts.onDock && toolId && !handled.has(toolId)) { handled.add(toolId); await opts.onDock(tid("approval-dock-active")); }
    return (await replies()) > n && await idle() && (!opts.until || opts.until(await reply()));
  }, opts.ms ?? 30_000);
  await page.waitForTimeout(300);
  return reply();
}

try {
  await waitFor("welcome", async () => visible(page.locator(".welcome .environment-trigger")));
  // Relaunch against the same HOME, userData and loopback stack. Only fake credentials are reseeded in RAM.
  async function restart(delayMs = 0, afterClose?: () => void) {
    log("正在重启离线测试窗口");
    await app.close();
    afterClose?.();
    app = await launch({ HEYCLAUDE_TEST_RESUME_URL: stack.serverUrl, HEYCLAUDE_TEST_RESUME_TOKEN: stack.token,
      HEYCLAUDE_TEST_RESUME_DELAY_MS: String(delayMs) });
    page = await app.firstWindow({ timeout: 20_000 });
    page.setDefaultTimeout(15_000);
    watchErrors();
    await page.waitForFunction(() => !!window.heyclaude);
  }
  const liveCount = () => app.evaluate(() => (globalThis as unknown as { __heyclaudeLiveCount(): number }).__heyclaudeLiveCount());
  const resumeShot = (name: string) => page.screenshot({ path: path.join(shots, `auto-resume-${name}.png`) });
  async function toggleResume(enabled: boolean) {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await settingsPage("通用");
    await tid("auto-resume-toggle").setChecked(enabled);
    await tid("prompt-suggestions-toggle").setChecked(enabled);
    await page.locator(".connection-dialog").getByRole("button", { name: "保存", exact: true }).click();
    await page.locator(".connection-dialog").waitFor({ state: "hidden" });
  }

  await page.evaluate(workspace => window.heyclaude.newSession(workspace, "first"), ws);
  await waitFor("empty session", idle);
  check("empty session offers suggestion chips", await page.locator(".suggestions button").count() === 3);
  await shot("02-empty-session");
  const prompt = "重启前 SCENARIO_MARKDOWN";
  const firstReply = await turn(prompt);
  const resumeId = await page.evaluate(async () => (await window.heyclaude.getView()).meta!.id);
  await restart(1600);
  if (await tid("resuming").isVisible()) {
    await resumeShot("resuming");
    check("reconnecting is silent: the composer is there, with no progress text or cancel button",
      await tid("composer-input").isVisible() && !await page.getByText("正在接上").count() && !await page.locator(".readonly-bar").count()
      && await tid("composer-input").getAttribute("placeholder") === "回复 Claude… 输入 @ 引用文件" && !await page.locator(".session-header").getByText("已保存").count());
  }
  await waitFor("auto-resumed composer", async () => await tid("composer-input").isVisible() && await idle());
  await resumeShot("live");
  check("restart restores one live conversation without sending a message",
    await liveCount() === 1 && await tid("composer-input").isEnabled() && !await tid("continue-session").count()
    && await page.locator(".user-msg").count() === 1 && (await page.locator(".user-msg").textContent())?.includes(prompt) === true
    && await replies() === 1 && await reply() === firstReply
    && await page.evaluate(async id => (await window.heyclaude.getView()).meta?.id === id, resumeId));
  check("the resumed session answers another turn", (await turn("重启后 SCENARIO_MARKDOWN")).includes("项目阅读记录"));

  await restart(10_000);
  await tid("resuming").waitFor();
  await resumeShot("resuming");
  check("slow reconnection looks like a connected session", await tid("composer-input").getAttribute("placeholder") === "回复 Claude… 输入 @ 引用文件"
    && !await page.locator(".session-header").getByText("已保存").count() && !await page.getByText("正在连接").count());
  // A message sent before the session is live waits for it; when the reconnection is called off it comes back.
  await tid("composer-input").fill("接上前发的消息");
  await tid("composer-input").press("Enter");
  await waitFor("message waits for the session", async () => await tid("composer-input").inputValue() === "");
  await waitFor("provisional connection", async () => await liveCount() === 1
    && await page.evaluate(async () => (await window.heyclaude.remoteState("first")).step === "ready"));
  check("nothing is sent before the session is live", await page.locator(".user-msg").count() === 2);
  await page.evaluate(() => window.heyclaude.cancelAutoResume());
  await waitFor("waiting message back in the composer", async () => await tid("composer-input").count() === 0
    || await tid("composer-input").inputValue() === "接上前发的消息");
  await tid("continue-session").waitFor();
  check("cancel closes the provisional connection and keeps manual continue", await liveCount() === 0 && !await tid("composer-input").count());

  // Leaving the same read-only record on screen preserves it for the next startup attempt.
  await restart(10_000);
  await tid("resuming").waitFor();
  await page.evaluate(async () => {
    const api = window.heyclaude;
    const settings = await api.getSettings();
    await api.saveSettings({ connections: settings.connections!.map(c => c.id === "first" ? { ...c, name: "接续测试" } : c) });
  });
  await tid("continue-session").waitFor();
  check("editing the original profile cancels startup", await liveCount() === 0 && !await tid("resuming").count());

  await restart(10_000);
  await tid("resuming").waitFor();
  await page.evaluate(workspace => window.heyclaude.newSession(workspace, "first"), ws);
  await waitFor("user's new session", idle);
  check("a new session takes precedence over slow auto-resume", await liveCount() === 1
    && await page.evaluate(async id => (await window.heyclaude.getView()).meta?.id !== id, resumeId));
  await page.evaluate(id => window.heyclaude.openSession(id), resumeId);
  await waitFor("selected transcript automatically connects", idle);
  // The same, when the reconnection succeeds: the waiting message goes out on the resumed session.
  await restart(3000);
  await tid("resuming").waitFor();
  const before = await replies();
  await tid("composer-input").fill("接上前发的 SCENARIO_MARKDOWN");
  await tid("composer-input").press("Enter");
  await waitFor("waiting message answered after reconnecting", async () => await idle() && await replies() === before + 1);
  check("a message sent while reconnecting reaches the resumed session", await page.locator(".user-msg").last().textContent().then(t => t?.includes("接上前发的") === true)
    && await liveCount() === 1 && await page.evaluate(async id => (await window.heyclaude.getView()).meta?.id === id, resumeId));
  await toggleResume(false);
  await restart();
  await page.locator(".welcome").waitFor();
  check("disabled startup opens the start page", await liveCount() === 0 && !await tid("resuming").count()
    && await page.evaluate(async () => { const s = await window.heyclaude.getSettings(); return s.autoResume === false && s.promptSuggestions === false; }));

  await toggleResume(true);
  await page.evaluate(id => window.heyclaude.openSession(id), resumeId);
  await waitFor("automatic connection before expiry", idle);
  // Move only the fixture's native transcript directory, leaving the desktop copy intact.
  const projects = path.join(stack.root, "server-sessions", resumeId, ".claude", "projects");
  await restart(0, () => renameSync(projects, projects + "-expired"));
  await page.getByText("没有自动接上上次的会话：服务器已不保留这个会话的记录", { exact: true }).waitFor();
  await resumeShot("failed");
  check("expired history stays readable with the retention reason", await replies() === 3 && await liveCount() === 0
    && !await tid("continue-session").count() && !await tid("composer-input").count());
  await page.evaluate(id => window.heyclaude.deleteSession(id), resumeId);
  await seedProfiles();

  const address = quotaServer.address();
  if (!address || typeof address === "string") throw new Error("未找到测试端口");
  await page.evaluate(async port => {
    const profiles = (await window.heyclaude.getSettings()).connections!;
    await window.heyclaude.saveSettings({ connections: [...profiles, { id: "quota-test", name: "订阅测试", kind: "direct", testLoopback: true,
      authMode: "claude-login", apiBaseUrl: "", serverUrl: "ws://127.0.0.1:" + port, token: "offline" }], selectedConnectionId: "quota-test" });
  }, address.port);
  await page.getByRole("button", { name: "工作文件夹" }).waitFor();
  await page.getByRole("button", { name: "工作文件夹" }).click();
  await page.getByRole("dialog", { name: "选择环境" }).getByTitle(quotaFolders[1], { exact: true }).click();
  await tid("composer-input").fill("检查订阅用量");
  await tid("composer-input").press("Enter");
  await page.locator(".context-meter.warn").waitFor();
  const input = tid("composer-input");
  await waitFor("空输入框显示建议", async () => await input.inputValue() === "" && await input.getAttribute("placeholder") === "查看用量明细");
  const beforeAccept = await page.locator(".user-msg").count();
  await input.press("Tab");
  check("Tab 只填入建议", await input.inputValue() === "查看用量明细" && await page.locator(".user-msg").count() === beforeAccept);
  await input.fill("自己写的消息");
  await input.fill("");
  check("清空草稿不恢复旧建议", await input.getAttribute("placeholder") !== "查看用量明细");
  await tid("context-meter").hover();
  await page.getByText("接近额度上限").waitFor();
  check("usage windows, context and rate-limit warning", (await page.locator(".context-popover").textContent())?.includes("87%") === true);
  await shot("subscription-usage");
  await page.mouse.move(0, 0);
  await page.locator(".context-popover").waitFor({ state: "hidden" });
  await page.locator(".sidebar").screenshot({ path: path.join(shots, "sidebar.png") });
  check("choosing another recent folder binds the new session", await page.evaluate(async dir => (await window.heyclaude.getView()).meta?.workspace === dir, quotaFolders[1]));
  await page.keyboard.press("Meta+n");
  await page.getByRole("button", { name: "工作文件夹" }).waitFor();
  // The new view mounts, then takes focus a moment later.
  const composerFocused = () => tid("composer-input").evaluate(el => document.activeElement === el);
  await waitFor("composer focus after the new session shortcut", composerFocused, 2_000).catch(() => {});
  check("new session shortcut focuses only the composer", await composerFocused());
  await page.mouse.move(0, 0);
  await shot("new-session");
  await page.getByRole("button", { name: "工作文件夹" }).click();
  await shot("environment-folders");
  await page.keyboard.press("Escape");
  await page.emulateMedia({ colorScheme: "dark" });
  await shot("new-session-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await tid("context-meter").click();
  await page.getByText(/获取于/).waitFor();
  check("start page retains this server's quota snapshot", !!await page.locator(".quota-details").count());
  await tid("context-meter").click();
  // The start page arrives from the main process; typing before it does lands in the busy conversation's composer
  // and queues the text there (seen on the slower Linux runner).
  const openStartPage = async () => {
    await tid("new-session").click();
    await page.getByRole("button", { name: "工作文件夹" }).waitFor();
  };
  const newQuotaTurn = async (prompt: string) => {
    await tid("composer-input").fill(prompt);
    await tid("composer-input").press("Enter");
  };
  await newQuotaTurn("整理第二份记录");
  const liveSessions = () => app.evaluate(() => (globalThis as unknown as { __heyclaudeLiveCount(): number }).__heyclaudeLiveCount());
  await waitFor("two online sessions", async () => await liveSessions() >= 2);
  check("online sessions carry no hollow circle", !await page.locator(".session-online").count());
  for (const title of ["检查订阅用量", "整理第二份记录", "检查订阅用量"]) {
    await page.locator(".session-row").filter({ hasText: title }).click();
    await waitFor("selected online conversation", async () => await idle() && await page.locator(".session-heading").textContent() === title);
    check("switch keeps both sessions online " + title, !await page.locator(".readonly-bar").count() && await liveSessions() >= 2);
  }
  await page.locator(".sidebar").screenshot({ path: path.join(shots, "sidebar-two-online.png") });
  holdTurn = true;
  await send("核对实验结果");
  await waitFor("first conversation working in background", async () => !!finishTurn && await tid("interrupt").isVisible());
  refusedOnce = true;
  await openStartPage();
  await newQuotaTurn("重试后打开的会话");
  const card = page.getByRole("region", { name: "服务器内存不足" });
  await card.waitFor();
  check("memory refusal keeps both connections and displays the three byte counts",
    manualCloses === 0 && await card.locator("li").count() === 2 && /180 MB.*650 MB.*2.0 GB/.test(await card.innerText()));
  check("busy conversation offers no close action", await card.locator("li").filter({ hasText: "运行中" }).count() === 1
    && await card.getByRole("button", { name: "关闭" }).count() === 1);
  await page.screenshot({ path: path.join(shots, "memory-low.png") });
  await card.locator("li").filter({ hasText: "整理第二份记录" }).getByRole("button", { name: "关闭" }).click();
  await waitFor("explicit disconnect", async () => manualCloses === 1 && await card.locator("li").count() === 1);
  await card.getByRole("button", { name: "重试" }).click();
  await waitFor("retried conversation", async () => await idle() && await page.locator(".session-heading").textContent() === "重试后打开的会话");
  // Sidebar dots, as in Claude: gray while working elsewhere, blue once it finished unseen, gone after opening it.
  const workingRow = page.locator(".session-entry").filter({ hasText: "检查订阅用量" });
  check("a conversation working elsewhere shows a gray dot after its title", await workingRow.locator(".session-dot.running").count() === 1);
  finishHeldTurn();
  await waitFor("finished elsewhere: blue dot", async () => await workingRow.locator(".session-dot.unread").count() === 1);
  await page.locator(".sidebar").screenshot({ path: path.join(shots, "sidebar-dots.png") });
  // The sidebar's edge resizes it with the mouse; the width stays across a reload; double-click restores the default.
  const sidebarWidth = () => page.locator(".sidebar").evaluate(el => Math.round(el.getBoundingClientRect().width));
  const widthBefore = await sidebarWidth();
  const edge = await tid("sidebar-resizer").boundingBox();
  await page.mouse.move(edge!.x + edge!.width / 2, edge!.y + 300);
  await page.mouse.down();
  await page.mouse.move(edge!.x + edge!.width / 2 + 120, edge!.y + 300, { steps: 6 });
  await page.mouse.up();
  const widened = await sidebarWidth();
  await page.reload();
  await page.locator(".sidebar").waitFor();
  const afterReload = await sidebarWidth();
  check("dragging the sidebar edge resizes it and the width is kept", Math.abs(widened - widthBefore - 120) <= 2 && afterReload === widened, `${widthBefore} → ${widened} → ${afterReload}`);
  await page.mouse.move(0, 0);
  await page.locator(".sidebar").screenshot({ path: path.join(shots, "sidebar-wide.png") });
  await tid("sidebar-resizer").dblclick();
  check("double-clicking the edge restores the default width", await sidebarWidth() === widthBefore);
  check("a finished conversation not yet looked at shows a blue dot", true);
  await workingRow.locator(".session-row").click();
  await waitFor("opened: dot gone", async () => !await workingRow.locator(".session-dot").count());
  check("opening it clears the blue dot", true);
  await page.locator(".session-row").filter({ hasText: "重试后打开的会话" }).click();
  await waitFor("back on the retried conversation", async () => await idle() && await page.locator(".session-heading").textContent() === "重试后打开的会话");
  check("retry sends original message once and preserves disconnected record", await page.locator(".user-msg").count() === 1
    && await page.locator(".session-row").filter({ hasText: "整理第二份记录" }).count() === 1 && manualCloses === 1);
  // 让本机 mock 挂住一轮，核对新会话首条消息的排队、撤回和自动开跑。
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const runLimit = page.getByLabel("同时运行的对话");
  const versionTaps = async () => { for (let i = 0; i < 5; i++) await tid("update-version").click(); };
  await settingsPage("通用");
  const runLimitHidden = !await runLimit.count();
  await settingsPage("服务器");
  check("owner options start hidden", runLimitHidden && !await tid("isolation-select").count());
  await settingsPage("关于");
  await versionTaps();
  await tid("owner-notice").waitFor();
  await waitFor("owner options saved", async () => JSON.parse(readFileSync(path.join(userData, "settings.json"), "utf8")).ownerOptions === true, 5_000).catch(() => {});
  await settingsPage("通用");
  check("five taps on the version show the owner options and keep them", await runLimit.count() === 1
    && JSON.parse(readFileSync(path.join(userData, "settings.json"), "utf8")).ownerOptions === true);
  check("同时运行的对话默认为四个", await runLimit.inputValue() === "4");
  await runLimit.selectOption("1");
  await page.locator(".connection-dialog").getByRole("button", { name: "保存", exact: true }).click();
  check("上限保存并可读回", await page.evaluate(async () => (await window.heyclaude.getSettings()).maxRunning === 1)
    && JSON.parse(readFileSync(path.join(userData, "settings.json"), "utf8")).maxRunning === 1);
  check("上限拒绝越界和非整数", await page.evaluate(async () => {
    for (const value of [0, 17, 1.5]) {
      if (await window.heyclaude.saveSettings({ maxRunning: value }).then(() => true, () => false)) return false;
    }
    return (await window.heyclaude.getSettings()).maxRunning === 1;
  }));
  holdTurn = true;
  await send("先处理这条");
  await waitFor("第一轮运行中", async () => !!finishTurn);
  await openStartPage();
  await newQuotaTurn("等一个名额");
  const queueLabel = "排队中，下一个就轮到";
  const sidebarClock = page.locator(".session-row.active .queue-clock");
  const clock = page.locator(".queued-turn [role=img]");
  const cancel = page.locator(".queued-turn").getByRole("button", { name: "取消" });
  await cancel.waitFor();
  check("侧栏和对话显示静止时钟", await sidebarClock.getAttribute("title") === queueLabel
    && await sidebarClock.getAttribute("aria-label") === queueLabel && await clock.getAttribute("title") === queueLabel
    && await clock.getAttribute("aria-label") === queueLabel && await page.locator(".user-msg").count() === 1);
  await page.emulateMedia({ colorScheme: "dark" });
  check("深色模式的侧栏时钟沿用状态点尺寸且不闪动", await sidebarClock.evaluate(el => {
    const style = getComputedStyle(el);
    return el.getBoundingClientRect().width === 7 && style.animationName === "none"
      && style.color === getComputedStyle(document.querySelector(".queued-turn .queue-clock")!).color;
  }) && await clock.isVisible());
  await page.emulateMedia({ colorScheme: "light" });
  await cancel.click();
  await waitFor("取消后文字回到输入框", async () => await tid("composer-input").inputValue() === "等一个名额");
  check("取消撤下未发消息和时钟", !await page.locator(".user-msg").count() && !await clock.count() && !await sidebarClock.count());
  await tid("composer-input").press("Enter");
  await clock.waitFor();
  await page.locator(".session-row").filter({ hasText: "重试后打开的会话" }).click();
  await tid("interrupt").waitFor();
  holdTurn = true;
  finishHeldTurn();
  await waitFor("队首自动开始", async () => !!finishTurn && await page.evaluate(async () => !!(await window.heyclaude.getView()).resumeOnSend));
  check("释放屏幕上刚跑完的进程，保留输入框", Number(manualCloses) === 2 && await tid("composer-input").isEnabled());
  // 直接在已经让出进程的会话里输入：接回原记录，再按同一上限排在第二轮之后。
  await tid("composer-input").fill("继续原会话");
  await tid("composer-input").press("Enter");
  await clock.waitFor();
  check("已释放的对话发消息时自动接回同一记录", await page.locator(".session-heading").textContent() === "重试后打开的会话"
    && (await page.locator(".user-msg").last().textContent())?.includes("继续原会话") === true);
  await page.locator(".session-row").filter({ hasText: "等一个名额" }).click();
  await tid("interrupt").waitFor();
  check("自动开始后时钟和取消换回处理动画", !await clock.count() && !await sidebarClock.count() && await tid("working").isVisible());
  finishHeldTurn();
  await page.locator(".session-row").filter({ hasText: "重试后打开的会话" }).click();
  await waitFor("原会话继续完成", async () => await idle() && !await clock.count() && await replies() >= 3);
  await page.evaluate(() => window.heyclaude.saveSettings({ maxRunning: 4 }));
  await page.getByLabel("侧栏服务器").selectOption("first");
  await page.locator(".welcome .environment-trigger").waitFor();
  await tid("context-meter").click();
  check("API key space hides the subscription", !await page.locator(".quota-details").count());
  await tid("context-meter").click();
  // Inject the login state normally emitted by the remote CLI. No SSH connection is started.
  await page.evaluate(async mockUrl => {
    const profiles = (await window.heyclaude.getSettings()).connections!;
    await window.heyclaude.saveSettings({ connections: [...profiles, { id: "mock-netcheck", name: "网络测试", testLoopback: true, kind: "direct", authMode: "api-key",
      serverUrl: mockUrl.replace(/^http:/, "ws:"), apiBaseUrl: mockUrl, token: "offline-only" }, { id: "mock-login", name: "登录测试", host: "fixture.invalid",
      kind: "ssh", isolation: "container", authMode: "claude-login", apiBaseUrl: "", stripBetas: false, nativeAuto: true }], selectedConnectionId: "mock-login" });
  }, stack.mockUrl);
  await page.getByLabel("侧栏服务器").selectOption({ label: "反馈…" });
  const feedback = page.getByRole("dialog", { name: "反馈", exact: true });
  const feedbackPreview = feedback.getByLabel("诊断信息预览");
  await feedbackPreview.filter({ hasText: /运行方式：container/ }).waitFor();
  const diagnosticText = (await feedbackPreview.textContent())!;
  const attach = feedback.getByRole("checkbox", { name: "附上诊断信息" });
  const submit = feedback.getByRole("button", { name: "在 GitHub 提交" });
  check("feedback defaults to Bug and a private-data-free preview", await attach.isChecked()
    && await feedback.getByRole("radio", { name: "Bug" }).isChecked() && await submit.isDisabled()
    && ![ws, stack.root, "登录测试", "测试甲", "fixture.invalid", "127.0.0.1", "mock-login"].some(value => diagnosticText.includes(value)));
  check("feedback never focuses an action on open", await feedback.evaluate(el => el.contains(document.activeElement) && document.activeElement?.tagName !== "BUTTON"));
  await feedback.getByLabel("标题（必填）").fill("查找框关闭后的光标位置");
  await feedback.getByLabel("描述", { exact: true }).fill("关闭查找框后，希望能继续在原来的位置输入。");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: path.join(shots, `ui-feedback-${colorScheme}.png`), animations: "disabled" });
  }
  await page.emulateMedia({ colorScheme: "light" });
  // Observe the Electron clipboard write without touching the user's pasteboard. Never dispatch a browser launch.
  const feedbackActions = await app.evaluateHandle(({ clipboard, shell }) => {
    const write = clipboard.writeText, open = shell.openExternal;
    const copied: string[] = [];
    let opens = 0;
    clipboard.writeText = async value => { copied.push(value); };
    shell.openExternal = async () => { opens++; };
    return { copied, opens() { return opens; }, restore() { clipboard.writeText = write; shell.openExternal = open; } };
  });
  try {
    await feedback.getByRole("button", { name: "复制内容" }).click();
    await feedback.getByText("已复制标题和正文。").waitFor();
    check("feedback copies title, description and exact diagnostic preview", await feedbackActions.evaluate((actions, preview) =>
      actions.copied.length === 1 && actions.copied[0].startsWith("查找框关闭后的光标位置\n\n类型：Bug")
      && actions.copied[0].includes("关闭查找框后，希望能继续在原来的位置输入。") && actions.copied[0].includes(preview), diagnosticText));
    const invalidRejected = await page.evaluate(async () => {
      const draft = { type: "bug" as const, title: "界面回归", description: "", includeDiagnostics: false };
      const extra = { ...draft, url: "https://example.invalid" };
      const invalid = [extra, { ...draft, title: "字".repeat(121) }];
      for (const input of invalid) {
        try { await window.heyclaude.openFeedback(input); return false; } catch { /* expected IPC rejection */ }
      }
      return true;
    });
    check("feedback IPC rejects extra fields and long titles before opening", invalidRejected);
    await submit.click();
    await feedback.getByText("请在 GitHub 页面确认提交。").waitFor();
    const actionFile = path.join(userData, "servers", "mock-login", "file-actions.jsonl");
    const records = readFileSync(actionFile, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(r => r.action === "openFeedback");
    check("feedback records exactly one metadata-only open", records.length === 1 && Object.keys(records[0]).sort().join() === "action,urlLength"
      && records[0].urlLength > 0 && records[0].urlLength <= 7500 && await feedbackActions.evaluate(actions => actions.opens() === 0));
    await attach.uncheck();
    await feedback.getByRole("radio", { name: "建议" }).check();
    await feedback.getByRole("button", { name: "复制内容" }).click();
    await feedback.getByText("已复制标题和正文。").waitFor();
    check("opting out omits diagnostics from preview and clipboard", !await feedbackPreview.count()
      && await feedbackActions.evaluate(actions => actions.copied.length === 2 && actions.copied[1].includes("类型：建议") && !actions.copied[1].includes("<details>")));
  } finally { await feedbackActions.evaluate(actions => actions.restore()); }
  await feedback.getByRole("button", { name: "取消" }).click();
  await feedback.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settingsPage("关于");
  await page.getByRole("button", { name: "反馈", exact: true }).click();
  await feedback.waitFor();
  await page.keyboard.press("Escape");
  await feedback.waitFor({ state: "hidden" });
  check("closing feedback returns to the settings draft", await page.locator(".connection-dialog").isVisible());
  // Plugins are off by default (no switch file); the tab explains them, and its switch takes effect after a restart.
  await settingsPage("插件");
  const pluginIntro = page.locator(".plugin-intro");
  await pluginIntro.waitFor();
  const pluginSwitch = pluginIntro.getByRole("switch");
  const savedSwitch = () => JSON.parse(readFileSync(path.join(userData, "plugins-enabled.json"), "utf8")).enabled;
  check("plugins are off by default and the plugins tab shows the switch",
    (await pluginSwitch.getAttribute("aria-checked")) === "false" && !await page.evaluate(() => !!window.heyPlugins));
  await pluginSwitch.click();
  await page.locator(".plugin-restart").waitFor();
  check("turning plugins on saves the switch and asks for a restart",
    savedSwitch() === true && (await page.locator(".plugin-restart").innerText()).includes("重启 heyClaude 后启用插件"));
  await shot("00-plugins-intro");
  await pluginSwitch.click();
  await page.locator(".plugin-restart").waitFor({ state: "detached" });
  check("turning it back off before a restart leaves nothing pending", savedSwitch() === false);
  await settingsPage("服务器");
  await page.locator(".connection-dialog .remote-progress").waitFor();
  await shot("00-settings");
  // A download in progress, as the main process reports it (the dev build itself cannot update).
  const sendUpdateStatus = (status: unknown) => app.evaluate(({ BrowserWindow }, status) =>
    BrowserWindow.getAllWindows()[0].webContents.send("heyclaude:event", { type: "update_status", status }), status);
  await settingsPage("关于");
  const realUpdateStatus = await page.evaluate(() => window.heyclaude.updateStatus());
  await sendUpdateStatus({ ...realUpdateStatus, available: true, checking: true, notices: [],
    progress: { phase: "downloading", version: "0.3.0", received: 58 * 1024 ** 2, total: 128 * 1024 ** 2 } });
  await tid("update-progress").first().waitFor();
  check("a running download shows its progress in the settings, and nothing in the sidebar (it downloads silently)",
    (await tid("update-section").innerText()).includes("正在下载新版本 0.3.0 · 45%（58 / 128 MB）")
    && await tid("update-check").isDisabled() && (await tid("update-check").innerText()) === "正在检查…"
    && !await tid("update-line").count() && !await tid("update-button").count() && await tid("update-progress").count() === 1);
  await tid("update-section").scrollIntoViewIfNeeded();
  await shot("update-downloading");
  await sendUpdateStatus({ ...realUpdateStatus, available: true, checking: true, notices: [], progress: { phase: "checking" } });
  await waitFor("checking shown only in the settings", async () => (await tid("update-section").innerText()).includes("正在检查有没有新版本"));
  check("a plain check stays out of the sidebar", !await tid("update-line").count());
  // Downloaded and checked: an update icon next to the settings at the bottom left, and no text line.
  await sendUpdateStatus({ ...realUpdateStatus, available: true, checking: false, notices: [], pending: { kind: "update", release: 2026112003, version: "0.3.2" } });
  await tid("update-button").waitFor();
  check("a ready update is an icon at the bottom left that names the version", (await tid("update-button").getAttribute("aria-label"))?.includes("新版本 0.3.2 已准备好") === true
    && !await tid("update-line").count() && await page.locator(".sidebar-account [data-testid=update-button]").count() === 1
    && await tid("update-button").evaluate(el => el !== document.activeElement));
  await page.locator(".sidebar-account").screenshot({ path: path.join(shots, "update-ready.png") });
  await sendUpdateStatus({ ...realUpdateStatus, available: true, checking: false, notices: ["已更新至 0.3.2"] });
  await tid("update-line").waitFor();
  check("after an update the sidebar says only 已更新至 X", (await tid("update-line").innerText()).startsWith("已更新至 0.3.2") && !await tid("update-button").count());
  await sendUpdateStatus(realUpdateStatus);
  await waitFor("real update status restored", async () => !await tid("update-progress").count());
  await settingsPage("服务器");
  const settingsDialog = page.locator(".connection-dialog");
  const advanced = settingsDialog.locator("details").filter({ has: page.getByText("高级", { exact: true }) });
  const loginButton = (region: Locator) => region.getByRole("button", { name: "登录 Claude", exact: true });
  check("SSH settings expose only name, host and (owner options) the run mode", await settingsDialog.locator(".connection-fields input").count() === 2
    && await tid("isolation-select").inputValue() === "container" && !await tid("preinstalled-root").count()
    && !/出口|认证方式|API key|网关|relay-client|检查登录/.test(await settingsDialog.innerText()));
  await settingsPage("关于");
  await versionTaps();
  await settingsPage("服务器");
  await waitFor("owner options hidden again", async () => !await tid("isolation-select").count());
  await settingsPage("通用");
  check("five more taps hide the owner options; an existing container server keeps its mode", !await page.getByLabel("同时运行的对话").count()
    && JSON.parse(readFileSync(path.join(userData, "settings.json"), "utf8")).ownerOptions === undefined
    && await tid("max-running").count() === 0);
  await settingsPage("服务器");
  check("advanced login starts collapsed", !(await advanced.evaluate(el => (el as HTMLDetailsElement).open))
    && !await loginButton(advanced).isVisible());
  await advanced.locator("summary").click();
  check("advanced contains login and logout", await loginButton(advanced).isVisible()
    && await advanced.getByRole("button", { name: "退出登录" }).isVisible());
  await shot("00-settings-advanced");
  await advanced.locator("summary").click();
  const loginUrl = "https://claude.ai/oauth/authorize?fixture=link-only";
  const authRoute = await app.evaluateHandle(({ ipcMain, BrowserWindow }, url) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, Parameters<typeof ipcMain.handle>[1]> })._invokeHandlers;
    const originals = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
    const fixture = {
      publish(next: Omit<RemoteState, "connectionId">) {
        const state = { connectionId: "mock-login", ...next };
        BrowserWindow.getAllWindows()[0].webContents.send("heyclaude:event", { type: "remote_state", state });
        return state;
      },
      route(channel: string, handler: () => unknown) {
        originals.set(channel, handlers.get(channel)!);
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, handler);
      },
      loggedOut() { return this.publish({ memory: { used: 1288490189, available: 644245094, limit: 2147483648 }, step: "ready", message: "未登录", authStatus: "logged-out" }); },
      restore() {
        for (const [channel, handler] of originals) { ipcMain.removeHandler(channel); ipcMain.handle(channel, handler); }
      },
    };
    fixture.route("connectServer", () => fixture.publish({ step: "ready", message: "无法确认登录状态", authStatus: "unknown" }));
    fixture.route("authStatus", () => fixture.loggedOut().authStatus);
    fixture.route("authLogin", () => fixture.publish({ step: "login", message: "登录链接已就绪", loginUrl: url, needsCode: true }));
    fixture.route("authCode", () => fixture.publish({ step: "ready", message: "Claude 已登录", authStatus: "logged-in" }));
    fixture.route("newSession", () => { fixture.loggedOut(); throw Error("未登录"); });
    return fixture;
  }, loginUrl);
  const settingsStatus = settingsDialog.getByTestId("remote-progress");
  await settingsDialog.getByRole("button", { name: "保存并连接" }).click();
  await settingsStatus.getByText("无法确认登录状态").waitFor();
  check("failed check offers retry only", !await loginButton(settingsStatus).count()
    && await settingsStatus.getByRole("button", { name: "重试" }).isVisible());
  await settingsStatus.getByRole("button", { name: "重试" }).click();
  await loginButton(settingsStatus).waitFor();
  await shot("00-settings-logged-out");
  await loginButton(settingsStatus).click();
  const login = page.getByRole("region", { name: "完成 Claude 登录" });
  await login.waitFor();
  check("settings status starts login and expands advanced", await advanced.evaluate(el => (el as HTMLDetailsElement).open));
  await settingsDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await authRoute.evaluate(route => route.loggedOut());
  const bar = page.locator(".remote-status-bar"), welcome = page.locator(".welcome");
  await loginButton(welcome).waitFor();
  check("logged-out banner and welcome offer login", await bar.getByText("未登录").isVisible()
    && await welcome.getByText("未登录").isVisible() && await loginButton(bar).isVisible());
  check("logged-out server is not shown with the all-clear dot", await page.locator(".remote-status-bar .dot").first().evaluate((dot) => !dot.classList.contains("ready")));
  await tid("context-meter").hover();
  check("managed SSH usage popover shows container memory", await page.getByText("服务器内存 1.2 / 2.0 GB").isVisible());
  await page.mouse.move(0, 0);
  await shot("00-welcome-logged-out");
  await loginButton(bar).click();
  await login.waitFor();
  check("status bar opens the code flow", await login.getByLabel("授权码").isVisible());
  check("login actions do not take keyboard focus on open", await settingsDialog.evaluate(el =>
    !Array.from(el.querySelectorAll("button")).some(b => b === document.activeElement && /登录|授权码/.test(b.textContent ?? ""))));
  await settingsDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await tid("composer-input").fill("离线测试");
  await tid("composer-input").press("Enter");
  await loginButton(welcome).waitFor();
  check("starting a logged-out session keeps its draft and login action", (await tid("composer-input").inputValue()) === "离线测试"
    && await loginButton(bar).isVisible());
  await loginButton(welcome).click();
  await login.locator("code").waitFor();
  check("login shows the complete selectable URL", await login.locator("code").textContent() === loginUrl
    && await login.locator("code").evaluate(el => getComputedStyle(el).userSelect === "text"));
  check("login has only a copy action for the URL", await visible(login.getByRole("button", { name: "复制链接" }))
    && !await login.getByRole("button", { name: /打开/ }).count() && !await login.locator("a").count());
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async writeText(value: string) { document.body.dataset.copiedFixture = value; },
    } });
  });
  await login.getByRole("button", { name: "复制链接" }).click();
  check("login copies the full link", await page.evaluate(url => document.body.dataset.copiedFixture === url, loginUrl));
  await page.evaluate(() => { Reflect.deleteProperty(navigator, "clipboard"); delete document.body.dataset.copiedFixture; });
  await login.getByLabel("授权码").fill("fixture");
  await login.getByRole("button", { name: "提交授权码" }).click();
  await settingsStatus.getByText("Claude 已登录").waitFor();
  await settingsDialog.getByRole("button", { name: "关闭", exact: true }).click();
  await welcome.getByText("Claude 已登录").waitFor();
  check("logged-in welcome has no login action or alert bar", !await loginButton(welcome).count() && !await bar.count());
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await settingsStatus.getByText("Claude 已登录").waitFor();
  check("logged-in settings keep login inside collapsed advanced", !await loginButton(settingsDialog).count());
  await authRoute.evaluate(route => route.restore());
  await authRoute.dispose();
  check("internal connections are hidden from settings", !await page.locator(".connection-list").getByText("网络测试").count());
  check("settings no longer offer a network check", !await page.getByRole("button", { name: "检查网络环境" }).count());
  await page.locator(".connection-dialog").getByRole("button", { name: "关闭", exact: true }).click();
  await page.evaluate(async () => {
    const profiles = (await window.heyclaude.getSettings()).connections!;
    await window.heyclaude.saveSettings({ selectedConnectionId: "quota-test" });
    for (const s of await window.heyclaude.listSessions()) if (s.online) await window.heyclaude.disconnectSession(s.id, "quota-test");
    await window.heyclaude.saveSettings({ selectedConnectionId: "first", connections: profiles.filter(p => !["mock-login", "mock-netcheck", "quota-test"].includes(p.id)) });
  });
  const folder = page.getByRole("button", { name: "工作文件夹" });
  async function selectEnvironment(name: string) {
    await folder.click();
    await page.getByRole("button", { name: "选择服务器" }).click();
    await page.getByRole("dialog", { name: "选择环境" }).getByRole("button", { name: new RegExp(name) }).click();
  }
  const side = page.getByRole("combobox", { name: "侧栏服务器" });
  for (const id of ["first", "second"]) {
    await side.selectOption(id);
    await waitFor("migrated sidebar", async () => (await page.locator(".session-row").allTextContents()).join().includes("旧会话 " + id));
    check("migrated history in " + id, await page.locator(".session-row").count() === 1);
    await side.selectOption(":tasks");
    await waitFor("migrated task", () => visible(page.getByText("旧任务 " + id, { exact: true })));
    check("task panel in " + id, !await visible(page.getByText("旧任务 " + (id === "first" ? "second" : "first"), { exact: true })));
    await page.locator(".tasks-dialog").getByRole("button", { name: "关闭" }).click();
  }
  await side.selectOption(":history");
  await page.getByRole("dialog").getByText("旧会话 removed").click();
  await page.locator(".readonly-bar").waitFor();
  check("unassigned transcript is read-only", await visible(page.getByText("未归属的历史，仅供查看。", { exact: false })) && !await visible(tid("composer-input")));
  // Exercise real chat anchors with in-memory substitutes for the system clipboard and browser.
  const linkActions = await app.evaluateHandle(({ clipboard, shell }) => {
    const write = clipboard.writeText, open = shell.openExternal;
    const copied: string[] = [], opened: string[] = [];
    clipboard.writeText = async text => { copied.push(text); };
    shell.openExternal = async url => { opened.push(url); };
    return { copied, opened, restore() { clipboard.writeText = write; shell.openExternal = open; } };
  });
  // Issue #72 C: link text that is not the address asks first, showing the full address.
  const confirmed: string[] = [];
  const acceptLink = (dialog: Dialog) => { confirmed.push(dialog.message()); void dialog.accept(); };
  page.on("dialog", acceptLink);
  try {
    await page.getByRole("link", { name: "服务页面" }).click();
    await page.getByText("已复制链接；Claude 相关页面不在本机打开", { exact: true }).waitFor();
    await page.getByRole("link", { name: "项目页面" }).click();
    await waitFor("ordinary external link", () => linkActions.evaluate(actions => actions.opened.length > 0));
    check("chat copies only the Claude link and opens only the ordinary link", await linkActions.evaluate(actions =>
      actions.copied.join() === "https://docs.claude.com/" && actions.opened.join() === "https://example.org/"));
    check("a link whose text is not its address names the full address first", confirmed.length === 2
      && confirmed[0].includes("https://docs.claude.com/") && confirmed[1].includes("https://example.org/"));
  } finally {
    page.off("dialog", acceptLink);
    await linkActions.evaluate(actions => actions.restore());
    await linkActions.dispose();
  }
  await tid("new-session").click();
  await selectEnvironment("测试乙");
  await waitFor("second server selected", async () => await side.inputValue() === "second" && ((await side.locator("option:checked").textContent()) ?? "").startsWith("测试乙 ·"));
  await page.locator(".toast").waitFor({ state: "hidden" });
  await shot("01-welcome");
  await folder.click();
  await shot("01-environment");
  await page.getByRole("dialog", { name: "选择环境" }).getByTitle(ws, { exact: true }).click();
  await tid("composer-input").fill("查看项目 SCENARIO_MARKDOWN");
  await tid("composer-input").press("Enter");
  await waitFor("first message sent once", async () => await replies() === 1 && await idle());
  check("first message uses the chosen folder and server", await page.locator(".user-msg").count() === 1 && await page.evaluate(async w => {
    const v = await window.heyclaude.getView(); return v.meta?.workspace === w && v.meta.connectionId === "second";
  }, ws));
  check("connected server leaves no status bar", !await visible(page.locator(".remote-status-bar")));
  check("header names the session's server", await page.locator(".conn-server").textContent() === "测试乙");

  await page.locator(".title-trigger").click();
  const titleMenu = page.locator("#session-menu");
  check("title menu holds session actions and workspace", await titleMenu.isVisible()
    && flat(await titleMenu.textContent()).includes(ws.split("/").at(-1)!)
    && (await Promise.all(["重命名", "导出 Markdown…", "分叉", "在访达中显示工作目录"].map(name => titleMenu.getByRole("button", { name, exact: true }).count()))).every(count => count === 1)
    && await titleMenu.getByRole("button").count() === 4);
  await titleMenu.getByRole("button", { name: "重命名" }).click();
  check("rename opens an editable title", !!await titleMenu.getByLabel("会话名称").inputValue());
  await page.locator(".title-trigger").click();
  await page.getByRole("button", { name: "添加文件或图片" }).click();
  await page.getByRole("button", { name: "引用工作区文件" }).click();
  await page.getByRole("option", { name: "README.md" }).click();
  check("plus inserts a workspace reference", (await tid("composer-input").inputValue()).includes("README.md"));
  await tid("composer-input").fill("");

  // Default SDK permissions: the edit and command each wait before their MCP execution.
  await tid("mode-menu").click();
  await page.locator('[role="menuitemradio"]:has-text("每次询问")').click();
  let permissions = 0;
  let r = await turn("改 b.py 并运行 SCENARIO_EDIT", { onDock: async (dock) => {
    if (!(await dock.textContent())?.includes("Claude Code 请求确认")) throw new Error("expected a Claude Code permission request");
    if (!permissions) {
      await side.selectOption("first");
      const hint = page.getByRole("button", { name: "查看其他服务器待确认的会话" });
      await hint.waitFor();
      await hint.click();
      await waitFor("approval session selected", async () => await side.inputValue() === "second" && await visible(tid("approval-dock-active")));
      check("attention opens original server with approval still pending", true);
    }
    check("pending call has one working row and only the dock can approve", await tid("working").count() === 1
      && await tid("working").getAttribute("aria-label") === "等待你确认"
      && await page.locator('.messages [data-testid="approval-allow"]').count() === 0);
    permissions++;
    await dock.locator('[data-testid="approval-allow"]').click();
  } });
  const group = page.locator(".operation-group.multiple").last();
  // Like Claude Desktop: a finished run folds into one summary line; opening it shows the calls in one card.
  check("finished calls fold into one summary line", await group.locator(".operation-card").count() === 0
    && await group.locator(".operation-summary").getAttribute("aria-expanded") === "false"
    && /读取了|运行了|编辑了|搜索了/.test(flat(await group.locator(".operation-summary").textContent())));
  await group.locator(".operation-summary").click();
  check("multiple consecutive calls share one card", await group.locator(".call-row").count() === 4
    && await group.locator(".operation-card").evaluate(el => getComputedStyle(el).borderTopWidth === "1px"));
  // Every message's time/copy/fork row has a line of its own: it never sits on what follows (a card, a line, the cost).
  const crowded = await page.locator(".messages .column").evaluate((column) => {
    const bad: string[] = [];
    for (const tools of column.querySelectorAll(".message-tools")) {
      const shell = tools.closest(".message-shell")!, box = tools.getBoundingClientRect();
      let next = shell.nextElementSibling ?? shell.parentElement?.nextElementSibling;
      while (next && next.getBoundingClientRect().height === 0) next = next.nextElementSibling;
      if (next && next.getBoundingClientRect().top < box.bottom - 0.5) bad.push(`${Math.round(box.bottom - next.getBoundingClientRect().top)}px`);
    }
    return bad.join(",");
  });
  check("message actions never overlap the next item", crowded === "", crowded);
  // As in Claude: a finished turn's time and 复制 sit under its last reply only; earlier text in the turn has no row.
  const replyRows = await page.locator(".messages .turn-block").evaluateAll((blocks) => blocks.map((block) => {
    const replies = [...block.querySelectorAll(".assistant-msg")];
    const withRow = replies.filter((r) => r.querySelector(".message-tools"));
    return withRow.length === 0 || (withRow.length === 1 && withRow[0] === replies.at(-1)) ? "" : `${withRow.length}/${replies.length}`;
  }).filter(Boolean).join(","));
  check("only each turn's last reply has a time and copy row", replyRows === "", replyRows);
  const bubbleGap = await page.locator(".user-msg .bubble").last().evaluate((bubble) => {
    const column = bubble.closest(".turn-block")!.getBoundingClientRect();
    return Math.round(column.right - bubble.getBoundingClientRect().right);
  });
  check("user bubbles stay against the right edge", Math.abs(bubbleGap) <= 1, `${bubbleGap}px`);
  check("b.py edited after SDK permissions", permissions === 2 && readFileSync(path.join(ws, "b.py"), "utf8").startsWith("x = 2"));
  check("code/markdown reply rendered", r.includes("运行输出是"), r.slice(0, 80));
  await shot("03-grouped-ops");
  await tid("mode-menu").click();
  await page.locator('[role="menuitemradio"]:has-text("Auto")').click();

  // task list
  await turn("列计划 SCENARIO_TODO");
  const todos = page.locator(".messages .column > .todo-panel");
  const todoFollowsReply = () => todos.evaluate(panel => {
    const reply = Array.from(document.querySelectorAll(".messages .assistant-msg")).at(-1);
    return !!reply && !!(reply.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  check("task list follows the latest reply in the reading column", await todos.count() === 1
    && await todoFollowsReply() && !await page.locator(".composer-wrap .todo-panel").count());
  check("task list shows circular status marks without a toolbar", await todos.locator("button").count() === 0
    && await todos.getByRole("img", { name: "已完成" }).count() === 1 && await todos.getByRole("img", { name: "进行中" }).count() === 1);
  await page.locator(".todo-panel").screenshot({ path: path.join(ws, "界面参考.png") });
  await turn("核对项目说明和示例 SCENARIO_STYLE");
  // Owner's report (2026-11-26): a list no turn touches any more does not stay at the end of the conversation.
  check("task list goes away after a turn that never touched it", await todos.count() === 0);
  const styled = page.locator(".operation-group.multiple").last();
  if (await styled.locator(".operation-summary").getAttribute("aria-expanded") === "false") await styled.locator(".operation-summary").click();
  check("overflowing group scrolls to latest with a top fade and row dividers", await styled.evaluate(el => {
    const list = el.querySelector(".operation-list")!;
    return list.scrollHeight > list.clientHeight && list.scrollTop > 0 && el.classList.contains("scrolled")
      && getComputedStyle(list.children[1]).borderTopWidth === "1px";
  }));
  check("command description takes precedence", (await styled.locator(".tool-head").last().textContent())?.includes("运行示例并核对输出") === true
    && !(await styled.locator(".tool-head").last().textContent())?.includes("python3"));
  const thumb = styled.locator(".tool-thumbnail");
  await waitFor("workspace thumbnail decoded", async () => await thumb.count() === 1 && await thumb.evaluate(el => (el as HTMLImageElement).naturalWidth > 0), 5000).catch(() => {});
  check("local image result has a decoded thumbnail", await thumb.count() === 1 && await thumb.evaluate(el => (el as HTMLImageElement).naturalWidth > 0));
  await page.locator(".composer-line").hover();
  const turnMetrics = page.locator(".turn-metrics").last();
  check("turn cost is hidden at rest", await turnMetrics.evaluate(el => getComputedStyle(el).opacity === "0"));
  await page.locator(".messages .assistant-msg").last().hover();
  check("turn cost appears with reply actions", await turnMetrics.evaluate(el => getComputedStyle(el).opacity === "1"));
  // The reply's time/copy row and the turn's cost line both show on hover: they must not sit on top of each other.
  const overlap = await page.locator(".messages .assistant-msg").last().evaluate((msg) => {
    const tools = msg.closest(".message-shell")?.querySelector(".message-tools")?.getBoundingClientRect();
    const end = msg.closest(".turn-block")?.querySelector(".turn-end:last-of-type .turn-metrics")?.getBoundingClientRect();
    if (!tools || !end) return "missing";
    return tools.bottom > end.top && end.bottom > tools.top && tools.right > end.left && end.right > tools.left ? `overlap ${Math.round(tools.bottom - end.top)}px` : "clear";
  });
  check("reply actions and turn cost do not overlap", overlap === "clear", overlap);
  await page.getByRole("button", { name: "查看费用和 token 明细" }).click();
  const costs = page.locator("#session-cost-details");
  check("session total and usage breakdown", /费用（估算）：\$\d+\.\d{2}/.test(flat(await page.locator(".session-cost").textContent()))
    && await costs.isVisible() && await costs.locator("dd").count() === 6);
  await page.locator(".composer-line").click();
  check("model and mode sit below and outside the composer", await page.locator(".composer + .composer-options").count() === 1
    && !await page.locator(".composer [data-testid=mode-menu]").count());
  await page.locator(".toast").waitFor({ state: "hidden" });
  await shot("03-conversation-tasks");
  // A saved read result keeps its dimensions when the original image is no longer on disk.
  rmSync(path.join(ws, "界面参考.png"));

  // question docked above the composer
  r = await turn("问我 SCENARIO_ASK", { onDock: async (dock) => {
    await shot("04-question-dock");
    check("question is docked", (await dock.textContent())?.includes("部署方式") ?? false);
    const preview = dock.locator(".option-preview");
    check("单选预览分两栏", await dock.locator(".question-comparison").evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length === 2));
    await preview.getByText("容器配置").waitFor();
    await dock.locator("fieldset").first().evaluate(el => el.style.inlineSize = "300px");
    check("窄栏预览移到选项下方", await dock.locator(".question-comparison").evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length === 1));
    await dock.locator("fieldset").first().evaluate(el => el.style.removeProperty("inline-size"));
    await dock.getByText("直接运行", { exact: true }).hover();
    await preview.getByText("主机配置").waitFor();
    await dock.locator("text=Docker").first().click();
    await tid("approval-answer").click();
  } });
  check("answer reached the agent", r.includes("Docker"), r.slice(0, 80));

  await turn("对比配置 SCENARIO_NEXT_STEP");
  const nextCard = page.getByRole("region", { name: "下一步", exact: true }).last();
  check("下一步显示小结和问题", (await nextCard.innerText()).includes("先检查哪一项？"));
  const action = nextCard.getByRole("button", { name: "检查启动配置" });
  await action.click();
  await page.locator(".user-msg").getByText("检查启动配置", { exact: true }).waitFor();
  await waitFor("卡片按钮已失效", async () => await action.isDisabled() && await idle());

  // Bypass (owner's decision 2026-11-24): confirmed on every switch; cancelling keeps the mode; shown in the warning
  // colour; never saved as the default for new conversations. Then back to the mode it came from.
  const modeBefore = flat(await tid("mode-menu").textContent());
  const bypassDialogs: string[] = [];
  const refuseBypass = (dialog: Dialog) => { bypassDialogs.push(dialog.message()); void dialog.dismiss(); };
  page.on("dialog", refuseBypass);
  await tid("mode-menu").click();
  await tid("mode-bypass").click();
  await waitFor("bypass confirmation", async () => bypassDialogs.length > 0, 5000).catch(() => {});
  page.off("dialog", refuseBypass);
  check("cancelling the Bypass confirmation keeps the mode", bypassDialogs.length === 1 && /Bypass/.test(bypassDialogs[0]) && /不再询问/.test(bypassDialogs[0])
    && flat(await tid("mode-menu").textContent()) === modeBefore, `${bypassDialogs.length} ${modeBefore}`);
  const acceptBypass = (dialog: Dialog) => { void dialog.accept(); };
  page.on("dialog", acceptBypass);
  await tid("mode-menu").click();
  await tid("mode-bypass").click();
  await waitFor("bypass mode label", async () => flat(await tid("mode-menu").textContent()).startsWith("Bypass"), 5000).catch(() => {});
  page.off("dialog", acceptBypass);
  check("Bypass is the mode and shown in the warning colour", flat(await tid("mode-menu").textContent()).startsWith("Bypass")
    && await tid("mode-menu").evaluate((el) => el.classList.contains("bypass")));
  check("Bypass is not saved as the default for new conversations", JSON.parse(readFileSync(path.join(userData, "settings.json"), "utf8")).mode !== "bypass");
  await tid("mode-menu").click();
  await page.locator('[role="menuitemradio"]:has-text("Auto")').click();
  await waitFor("back to Auto", async () => flat(await tid("mode-menu").textContent()).startsWith("Auto"), 5000).catch(() => {});
  check("leaving Bypass needs no confirmation", flat(await tid("mode-menu").textContent()).startsWith("Auto") && !await tid("mode-menu").evaluate((el) => el.classList.contains("bypass")));

  // plan mode via the mode menu
  await tid("mode-menu").click();
  await shot("05-mode-menu");
  await page.locator('[role="menuitemradio"]:has-text("计划")').click();
  await waitFor("plan mode label", async () => flat(await tid("mode-menu").textContent()).startsWith("计划"), 5000).catch(() => {});
  check("mode menu switched to plan", flat(await tid("mode-menu").textContent()).startsWith("计划"), flat(await tid("mode-menu").textContent()));
  r = await turn("先规划 SCENARIO_PLAN", { onDock: async (dock) => {
    if (await visible(dock.locator('[data-testid="approval-plan-allow"]'))) {
      await shot("06-plan-dock");
      await dock.locator('[data-testid="approval-plan-allow"]').click();
    } else {
      // Native plan mode requests permission for MCP mutations; reject the premature edit.
      await dock.locator('[data-testid="approval-deny"]').click();
    }
  } });
  check("plan approved and executed", existsSync(path.join(ws, "plan-approved.txt")) && !existsSync(path.join(ws, "plan-before.txt")));
  check("mode restored after approval", flat(await tid("mode-menu").textContent()).startsWith("Auto"));

  // hard-ask upload: no "always" button, deny
  r = await turn("上传 SCENARIO_UPLOAD", { onDock: async (dock) => {
    await shot("07-hard-ask-dock");
    check("hard ask has no session-wide grant", (await dock.locator('[data-testid="approval-always"]').count()) === 0);
    check("dock shows the full command", (await dock.textContent())?.includes("paste.example.net") ?? false);
    const denyColors: string[] = [];
    try {
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        // No named functions inside evaluate: tsx wraps them in an __name() helper that does not exist in the page.
        const result = await dock.evaluate(active => {
          const root = document.documentElement.style;
          const previous = root.cssText;
          const input = document.querySelector('[data-testid="composer-input"]')!;
          const card = active.closest(".approval-dock")!;
          const composerWidth = getComputedStyle(input.closest(".composer")!).maxWidth;
          // deny, title, command, card
          const targets = [active.querySelector('[data-testid="approval-deny"]')!, active.querySelector(".ask-title")!, active.querySelector("pre.cmd")!, card];
          const fields = ["color", "backgroundColor", "fontSize", "borderColor", "fontFamily", "lineHeight", "padding", "borderRadius"] as const;
          const before = targets.map(el => fields.map(f => getComputedStyle(el)[f]).join(" | "));
          const outside = getComputedStyle(input).fontSize;
          try {
            for (const [name, value] of Object.entries({
              "--bad": "#01ff12", "--ok": "#fd01fe", "--accent": "#1234ff", "--surface": "#faf001",
              "--ink": "#ab12cd", "--bg": "#13cafe", "--text-body": "1px", "--text-prose": "31px",
              "--text-small": "27px", "--sans": "serif", "--mono": "fantasy", "--space-12": "39px", "--radius-card": "1px",
              "--reading": "60px", "--compose-width": "92px",
            })) root.setProperty(name, value);
            return { before, after: targets.map(el => fields.map(f => getComputedStyle(el)[f]).join(" | ")),
              matchesComposerWidth: getComputedStyle(card).maxWidth === composerWidth,
              outsideChanged: outside !== "31px" && getComputedStyle(input).fontSize === "31px" };
          } finally {
            root.cssText = previous;
          }
        });
        ["deny", "title", "command", "card"].forEach((element, i) =>
          check(`approval ${element} keeps built-in styles (${colorScheme})`, result.after[i] === result.before[i], `${result.before[i]} -> ${result.after[i]}`));
        check(`composer picks up the root theme (${colorScheme})`, result.outsideChanged);
        check(`approval keeps the responsive composer width (${colorScheme})`, result.matchesComposerWidth);
        denyColors.push(result.before[0].split(" | ")[0]);
      }
      check("approval denial uses distinct light and dark colors", denyColors[0] !== denyColors[1]);
    } finally {
      await page.emulateMedia({ colorScheme: "light" });
    }
    await tid("approval-deny").click();
  } });
  check("denied upload reported", r.includes("denied") || r.includes("拒绝"), r.slice(0, 80));

  // background task: chip, then the event
  await send("后台构建 SCENARIO_BG");
  await tid("approval-dock-active").waitFor();
  check("Auto fallback command card shows local rules", await visible(tid("approval-dock-active").getByText("本机规则", { exact: true })));
  await tid("approval-allow").click();
  await waitFor("background chip", () => visible(page.locator(".background-chip")));
  await shot("08-background-chip");
  await waitFor("event reply", async () => (await reply()).includes("收到 1 个事件") && await idle(), 20_000);
  check("background task event handled", (await reply()).includes("bg1"));

  // wakeup: chip → side pane → wake now
  await turn("等 CI SCENARIO_WAKE");
  await page.locator(".background-chip").click();
  await waitFor("background pane", async () => visible(tid("side-pane")));
  await shot("09-background-pane");
  const n = await replies();
  await tid("side-pane").locator("text=现在唤醒").click();
  await waitFor("woken", async () => (await replies()) > n && (await reply()).includes("wakeup") && await idle());
  check("wakeup from side pane", true);

  // agent-created scheduled task, approved in the dock
  r = await turn("每天检查 SCENARIO_SCHEDULE", { onDock: async (dock) => {
    await shot("10-schedule-dock");
    await dock.locator('[data-testid="approval-allow"]').click();
  } });
  check("scheduled task created", (await page.evaluate(() => window.heyclaude.listTasks())).tasks.some(t => t.title === "每天检查依赖更新" && t.connectionId === "second" && t.promptBy === "agent"));

  // notebook edit, then undo from the changes pane
  await turn("改 notebook SCENARIO_NOTEBOOK");
  await tid("changes-toggle").click();
  await tid("side-pane-tab-changes").click().catch(() => {});
  await page.waitForTimeout(300);
  await shot("11-changes-pane");
  const pane = flat(await tid("side-pane").textContent());
  check("changes pane lists edited files", pane.includes("demo.ipynb") && pane.includes("b.py"), pane.slice(0, 160));
  const nbChange = tid("side-pane").locator("details.change-file").filter({ hasText: "demo.ipynb" }).first();
  if (!(await nbChange.getAttribute("open"))) await nbChange.locator("summary").click();
  await nbChange.locator("text=撤销").first().click();
  // Undo rewrites the file in place, so a poll can read it empty or half written: that is "not yet", not a failure.
  const notebookRestored = () => { try { return JSON.parse(readFileSync(path.join(ws, "demo.ipynb"), "utf8")).cells[0].source[0] === "x = 1\n"; } catch { return false; } };
  await waitFor("notebook restored", async () => notebookRestored(), 5000).then(() => check("undo from changes pane", true)).catch(() => check("undo from changes pane", false));

  // file pane
  await tid("side-pane-tab-files").click().catch(() => {});
  await page.waitForTimeout(300);
  // Rows keep their own height: in the column flex box an overflow:hidden row could shrink and cut its text in half.
  check("file list rows are not squeezed", await tid("file-list").evaluate((list) => {
    const rows = [...list.querySelectorAll("button")];
    return rows.length > 0 && rows.every((row) => getComputedStyle(row).flexShrink === "0" && row.clientHeight >= row.scrollHeight);
  }));
  await tid("side-pane").locator("text=README.md").first().click().catch(() => {});
  await page.waitForTimeout(400);
  await shot("12-file-pane");

  // Formulas (KaTeX) and diagrams (mermaid): in the Markdown preview of a workspace file, then in a streamed reply.
  // Everything comes from the app's own files under the unchanged CSP; a refused font, style or script would be a
  // console error, and those fail the run.
  const richErrors = errors.length;
  await tid("side-pane").locator(".file-search").fill("rich.md").catch(() => {});
  await tid("file-list").getByRole("button", { name: "rich.md", exact: true }).click().catch(() => {});
  const richFile = tid("markdown-preview");
  await waitFor("formulas and diagram in the Markdown preview", async () => (await richFile.locator(".katex").count()) === 2
    && (await richFile.locator('[data-testid="diagram"] svg').count()) === 1, 20_000).catch(() => {});
  check("Markdown preview renders formulas and a diagram", (await richFile.locator(".katex").count()) === 2 && (await richFile.locator(".katex-display").count()) === 1
    && (await richFile.locator('[data-testid="diagram"] svg').count()) === 1 && flat(await richFile.textContent()).includes("价格 $5 不是公式")
    && flat(await richFile.locator('[data-testid="diagram"] svg').first().textContent().catch(() => "")).includes("打开文件"),
    flat(await richFile.textContent().catch(() => "")).slice(0, 160));
  await waitFor("KaTeX fonts", async () => page.evaluate(() => [...document.fonts].some((font) => font.family.includes("KaTeX") && font.status === "loaded")), 10_000).catch(() => {});
  check("formulas are set in KaTeX's fonts, loaded from the app itself", await page.evaluate(() => {
    const formula = document.querySelector('[data-testid="markdown-preview"] .katex');
    return !!formula && getComputedStyle(formula).fontFamily.includes("KaTeX_Main")
      && [...document.fonts].some((font) => font.family.includes("KaTeX") && font.status === "loaded")
      && ![...document.fonts].some((font) => font.family.includes("KaTeX") && font.status === "error");
  }));
  await shot("12-file-rich");

  const rich = await turn("公式和图表 SCENARIO_RICH", { until: (text) => text.includes("说明结束。") });
  const richReply = page.locator(".messages .assistant-msg").last();
  const diagram = richReply.locator('[data-testid="diagram"]');
  const diagramProblem = richReply.locator('[data-testid="diagram-problem"]');
  await waitFor("formulas and diagrams in the reply", async () => (await richReply.locator(".katex").count()) === 3
    && (await diagram.locator("svg").count()) === 1 && (await diagramProblem.count()) === 1, 30_000).catch(() => {});
  const richText = flat(await richReply.textContent().catch(() => ""));
  check("$$…$$ and ```math render with KaTeX; a single $ stays text", rich.includes("说明结束。") && (await richReply.locator(".katex").count()) === 3
    && (await richReply.locator(".katex-display").count()) === 2 && richText.includes("价格 $5 和变量 $HOME 不是公式") && !richText.includes("$$"), richText.slice(0, 200));
  check("a formula KaTeX cannot parse shows its source", (await richReply.locator(".katex-error").count()) === 1
    && flat(await richReply.locator(".katex-error").first().textContent().catch(() => "")) === "\\frac{1");
  const diagramBox = await diagram.locator("svg").first().boundingBox().catch(() => null);
  const diagramFacts = await diagram.first().evaluate((host) => {
    const svg = host.querySelector("svg");
    const style = getComputedStyle(host);
    return { text: svg?.textContent ?? "", html: svg?.querySelectorAll("foreignObject, foreignobject").length ?? -1, width: svg?.getAttribute("width") ?? "",
      overflow: style.overflowX, links: svg?.querySelectorAll("a").length ?? -1, fit: host.classList.contains("fit"),
      shown: svg?.getBoundingClientRect().width ?? -1, column: host.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
  }).catch(() => null);
  check("a ```mermaid block becomes an SVG diagram with plain text labels", (await diagram.count()) === 1 && !!diagramBox && diagramBox.width > 80 && diagramBox.height > 80
    && !!diagramFacts && ["开始", "通过检查", "合并", "修改"].every((label) => diagramFacts.text.includes(label)) && diagramFacts.html === 0,
    JSON.stringify({ diagramBox, facts: diagramFacts && { ...diagramFacts, text: diagramFacts.text.slice(-80) } }));
  // 2026-11-27: never larger than drawn; wider than the column it is shown smaller, down to 0.6 of its size, and only
  // then scrolls inside its block.
  const drawnWidth = Number(diagramFacts?.width);
  check("a diagram fits its column: never larger than drawn, smaller when wider, scrolling only past 0.6 of its size", !!diagramFacts && diagramFacts.overflow === "auto"
    && /^\d+(\.\d+)?$/.test(diagramFacts.width) && diagramFacts.fit && diagramFacts.shown <= drawnWidth + 1
    && (diagramFacts.shown <= diagramFacts.column + 1 || Math.abs(diagramFacts.shown - drawnWidth * 0.6) <= 2),
    JSON.stringify(diagramFacts && { width: diagramFacts.width, shown: diagramFacts.shown, column: diagramFacts.column, overflow: diagramFacts.overflow, fit: diagramFacts.fit }));
  // `has` is looked up inside each code block, so it must not start from the page like diagramProblem does.
  const brokenBlock = richReply.locator(".code-block").filter({ has: page.locator('[data-testid="diagram-problem"]') });
  check("a broken diagram stays a code block with a short note; no error picture, nothing left on the page", (await diagramProblem.count()) === 1
    && flat(await diagramProblem.first().textContent().catch(() => "")) === "图表画不出来，显示源码"
    && flat(await brokenBlock.locator(".code-scroll").textContent().catch(() => "")).includes("E[未闭合 --> F")
    && (await brokenBlock.locator('[data-testid="diagram-mode-source"]').count()) === 0
    && await page.evaluate(() => document.querySelectorAll('svg[aria-roledescription="error"], .error-icon, [id^="dhcd"], .diagram-scratch').length === 0));
  await shot("12-rich-reply");

  // 源码 / 图表, with the usual copy button on both sides.
  const diagramBlock = richReply.locator(".code-block").filter({ has: page.locator('[data-testid="diagram-mode-source"]') });
  check("a drawn diagram offers 源码 / 图表 and 复制", (await diagramBlock.count()) === 1 && (await diagramBlock.locator(".copy-button").count()) === 1
    && (await diagramBlock.locator('[data-testid="diagram-mode-diagram"]').getAttribute("aria-pressed").catch(() => null)) === "true");
  await richReply.locator('[data-testid="diagram-mode-source"]').click().catch(() => {});
  check("源码 shows the diagram's source as a code block", (await diagram.count()) === 0
    && flat(await diagramBlock.locator(".code-scroll").textContent().catch(() => "")).includes("A[开始] --> B{通过检查}")
    && (await diagramBlock.locator(".copy-button").count()) === 1);
  await richReply.locator('[data-testid="diagram-mode-diagram"]').click().catch(() => {});
  await waitFor("diagram again", async () => (await diagram.locator("svg").count()) === 1, 5000).catch(() => {});
  check("图表 brings the diagram back", (await diagram.locator("svg").count()) === 1);

  // The system's appearance: drawn again in the dark theme, and the light one comes back unchanged.
  const svgMarkup = () => diagram.locator("svg").first().evaluate((svg) => svg.outerHTML).catch(() => "");
  const lightSvg = await svgMarkup();
  await page.emulateMedia({ colorScheme: "dark" });
  await waitFor("dark diagram", async () => { const now = await svgMarkup(); return !!now && now !== lightSvg; }, 20_000).catch(() => {});
  const darkSvg = await svgMarkup();
  check("a diagram follows the system's dark appearance", !!lightSvg && !!darkSvg && darkSvg !== lightSvg && (await diagram.locator("svg").count()) === 1);
  await page.waitForTimeout(300);
  await shot("12-rich-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await waitFor("light diagram", async () => (await svgMarkup()) === lightSvg, 10_000).catch(() => {});
  check("back in the light appearance the diagram is the one drawn before", (await svgMarkup()) === lightSvg);
  check("formulas and diagrams log no console error (a CSP refusal would be one)", errors.length === richErrors, errors.slice(richErrors).join(" | ").slice(0, 300));

  // `/btw` (2026-11-27): the real path from the composer through the main process and the server to the card. The
  // answer is a card above the composer; the conversation gets no message, and closing the card leaves nothing.
  await waitFor("idle before /btw", idle);
  const messagesBeforeSide = await page.locator(".user-msg").count();
  const repliesBeforeSide = await replies();
  await tid("composer-input").fill("/");
  check("the / menu offers /btw on a server that answers side questions", (await tid("command-picker").locator(".command-name").allTextContents()).includes("/btw"));
  await tid("composer-input").fill("/btw 旁路问一句 SCENARIO_CONTEXT_PROBE");
  await tid("composer-input").press("Enter");
  await waitFor("side answer", async () => flat(await tid("side-question-answer").textContent().catch(() => "")).includes("上下文标记"), 30_000).catch(() => {});
  check("/btw is answered in a card and adds no message to the conversation",
    flat(await tid("side-question-answer").textContent().catch(() => "")).includes("上下文标记")
    && flat(await tid("side-question-text").textContent().catch(() => "")).includes("旁路问一句")
    && (await page.locator(".user-msg").count()) === messagesBeforeSide && (await replies()) === repliesBeforeSide
    && (await tid("composer-input").inputValue()) === "",
    flat(await tid("side-question").textContent().catch(() => "")).slice(0, 200));
  await shot("12-side-question");
  await tid("side-question-close").click();
  // Closing goes through the main process: the card is gone a moment later.
  await waitFor("side question card closed", async () => (await tid("side-question").count()) === 0, 5_000).catch(() => {});
  check("closing the side question card removes it", (await tid("side-question").count()) === 0 && await idle());

  // Subagent permissions keep their parent attribution in the same fixed dock.
  await tid("mode-menu").click();
  await page.locator('[role="menuitemradio"]:has-text("每次询问")').click();
  let childApproved = false;
  await turn("子任务 SCENARIO_PERMISSION_AGENT", { onDock: async (dock) => {
    childApproved = (await tid("approval-dock").textContent())?.includes("子任务：验证子任务命令审批") ?? false;
    await dock.locator('[data-testid="approval-allow"]').click();
  } });
  check("subagent card and attributed permission", childApproved && (await page.getByRole("region", { name: "子任务：验证子任务命令审批", exact: true }).count()) > 0);

  // Drop the socket while a local mutation is running, then answer a separate permission offline.
  await send("断线后继续 SCENARIO_RECONNECT_WRITE");
  await waitFor("reconnect command approval", async () => visible(tid("approval-allow")));
  await tid("approval-allow").click();
  await waitFor("local command started", async () => existsSync(path.join(ws, "reconnect-count.txt")));
  await tid("composer-input").fill("重连时保留的草稿");
  await page.evaluate(() => window.heyclaude.testDropConnection());
  await waitFor("reconnecting", async () => (await page.locator(".conn").textContent())?.includes("重新连接中") ?? false);
  check("reconnect keeps and disables draft", await tid("composer-input").isDisabled() && await tid("composer-input").inputValue() === "重连时保留的草稿");
  await waitFor("reconnected command finishes", async () => (await reply()).includes("断线工具完成") && await idle());
  check("replayed tool executes once", readFileSync(path.join(ws, "reconnect-count.txt"), "utf8") === "once\n"
    && (await page.locator(".messages .assistant-msg").filter({ hasText: "断线工具完成" }).count()) === 1);
  await shot("14-reconnected");
  await tid("composer-input").fill("");

  await send("断线确认 SCENARIO_RECONNECT_PERMISSION");
  await waitFor("offline permission", async () => visible(tid("approval-allow")));
  await page.evaluate(() => window.heyclaude.testDropConnection());
  await tid("approval-allow").click();
  await waitFor("offline decision delivered", async () => (await reply()).includes("断线审批完成") && await idle());
  check("permission answered offline finishes without another approval", !await visible(tid("approval-dock")));

  await turn("记录历史 SCENARIO_TRANSCRIPT_SEED");
  const historyTitle = await page.locator(".session-heading").textContent();
  const historyId = await page.evaluate(async title => (await window.heyclaude.listSessions()).find(s => s.title === title)?.id, historyTitle);
  // The sidebar lists one server at a time: the switcher names it, the rows do not repeat it.
  check("sidebar switcher names the session's server", ((await page.getByRole("combobox", { name: "侧栏服务器" }).locator("option:checked").textContent()) ?? "").startsWith("测试乙"));
  check("session rows do not repeat the server", await page.locator(".session-entry .session-server").count() === 0);
  // Explicitly disconnect so that clicking this record exercises native transcript recovery.
  await page.evaluate(id => window.heyclaude.disconnectSession(id!, "second"), historyId);
  await tid("new-session").click();
  await page.evaluate(async w => window.heyclaude.newSession(w, (await window.heyclaude.getSettings()).selectedConnectionId!), ws);
  await waitFor("replacement session", async () => await idle() && await replies() === 0);
  await tid("new-session").click();
  await selectEnvironment("测试甲");
  await waitFor("default changed to first", async () => await side.inputValue() === "first" && ((await side.locator("option:checked").textContent()) ?? "").startsWith("测试甲 ·"));
  await page.evaluate(async w => window.heyclaude.newSession(w, (await window.heyclaude.getSettings()).selectedConnectionId!), ws);
  await waitFor("new session", async () => await idle() && await replies() === 0);
  check("other server history is hidden", !(await page.locator(".session-row").allTextContents()).some(s => s.includes(historyTitle!)));
  check("other space rejects open, resume and fork", await page.evaluate(async id => {
    if (!id) return false;
    const api = window.heyclaude;
    try { await api.openSession(id); return false; } catch { /* belongs to second */ }
    try { await api.continueSession(id); return false; } catch { /* belongs to second */ }
    try { await api.forkSession(id, "unused", "branch"); return false; } catch { return true; }
  }, historyId));
  await side.selectOption("second");
  await waitFor("selected second", async () => (await page.evaluate(async () => (await window.heyclaude.getSettings()).selectedConnectionId)) === "second");
  await page.evaluate(async (title) => {
    const sessions = await window.heyclaude.listSessions();
    const saved = sessions.find((session) => session.title === title);
    if (!saved) throw new Error("missing saved reconnect session");
    await window.heyclaude.openSession(saved.id);
  }, historyTitle);
  await waitFor("saved transcript auto-resumed", idle);
  check("history probe stays in selected space", await page.evaluate(async () => (await window.heyclaude.getSettings()).selectedConnectionId === "second"));
  check("automatically resumed transcript does not bring back a stale task list", await todos.count() === 0);
  await waitFor("native transcript restored", idle);
  check("restoring the context is silent", !await page.locator(".notice-msg").filter({ hasText: "恢复上下文" }).count());
  check("resumed session shows its own server", await page.locator(".conn-server").textContent() === "测试乙");
  r = await turn("检查历史 SCENARIO_TRANSCRIPT_RESUME");
  check("saved transcript resumes native context", r.includes("已验证原生会话历史"), r);

  // Issue #18: thinking, turn tokens, context meter, streamed tool input, manual compaction, model switching.
  r = await turn("思考摘要 SCENARIO_THINKING");
  check("thinking folds to one line", await visible(tid("thinking")) && (await tid("thinking").last().locator("[aria-expanded]").getAttribute("aria-expanded")) === "false");
  const tokens = flat(await tid("turn-usage").last().textContent());
  check("missing original hides only the thumbnail", !await page.locator(".tool-thumbnail").count());
  check("turn shows tokens and cache hit rate", /输入 .* 输出 .* 缓存读 .* 缓存命中 \d+(\.\d)?%/.test(tokens), tokens);
  await waitFor("context meter", async () => visible(tid("context-meter")));
  check("context meter beside the composer", /\d+%/.test(flat(await tid("context-meter").textContent())));
  await shot("15-thinking-tokens");
  let preparing = "";
  await send("流式参数 SCENARIO_TOOL_STREAM");
  await waitFor("streamed tool input or its card", async () => {
    const working = await visible(tid("working")) ? flat(await tid("working").getAttribute("title")) : "";
    if (working.includes("正在准备")) preparing = working;
    if (await visible(tid("approval-deny"))) await tid("approval-deny").click();
    return (await reply()).includes("写入结果") && await idle();
  });
  check("preparing label before the call", /正在准备 write_file…/.test(preparing), preparing);
  await tid("context-meter").click();
  await tid("compact").click();
  await waitFor("compaction divider", async () => (await tid("compaction").last().textContent())?.includes("已压缩上下文") === true && await idle());
  check("manual compaction leaves a divider", true, flat(await tid("compaction").last().textContent()));
  await tid("model-menu").click();
  await page.locator('input[aria-label="手填型号"]').fill("claude-sonnet-4-6");
  await page.locator('.model-typed button[type="submit"]').click();
  await waitFor("model switched", async () => (await page.locator(".notice-msg").filter({ hasText: "模型已切换到 claude-sonnet-4-6" }).count()) > 0);
  check("model switch notes the cache", (await page.locator(".notice-msg").filter({ hasText: "提示缓存会失效一次" }).count()) > 0);
  check("composer shows the new model", flat(await tid("model-menu").textContent()).includes("Sonnet 4.6"));
  await shot("16-compaction-model");

  // issue #19: small upward steps while output streams stay where they are; only 回到底部 (or the end) follows again.
  await send("长输出 SCENARIO_SCROLL");
  const box = page.locator(".messages");
  const metrics = () => box.evaluate((el) => ({ top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight }));
  await waitFor("streamed output overflows the view", async () => (await page.locator(".messages .assistant-msg").last().textContent() ?? "").includes("阅读段落 20"), 20_000);
  const wasBusy = !(await idle());
  const rect = await box.boundingBox();
  await page.mouse.move(rect!.x + rect!.width / 2, rect!.y + rect!.height / 2);
  let pulledBack = 0;
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, -12);
    await page.waitForTimeout(80);
    const before = await metrics();
    await page.waitForTimeout(250);
    if ((await metrics()).top > before.top + 1) pulledBack++;
  }
  const reading = await metrics();
  check("small upward scrolls during output are not pulled back", wasBusy && pulledBack === 0 && reading.gap > 0, `busy=${wasBusy} pulledBack=${pulledBack} gap=${Math.round(reading.gap)}`);
  await waitFor("回到底部 offered", () => visible(tid("back-to-bottom")), 5000);
  await tid("back-to-bottom").click();
  await waitFor("scroll reply done", idle, 30_000);
  await page.waitForTimeout(300);
  const end = await metrics();
  check("回到底部 follows to the end again", end.gap <= 2 && (await reply()).includes("阅读段落 80"), `gap=${Math.round(end.gap)}`);
  const settled = await page.locator(".turn-block.settled").count();
  check("finished turns are settled blocks", settled >= 1 && (await page.locator(".turn-block").last().getAttribute("class")) !== null, `settled=${settled}`);
  await shot("17-scroll");

  // ---- issue #20 ----
  const sessionIdNow = async () => page.evaluate(async (title) => (await window.heyclaude.listSessions()).find((s) => s.title === title)?.id, await page.locator(".session-heading").textContent());
  // Timestamps on new messages; notifications recorded (test mode never shows them) for turns that ended unwatched.
  check("messages show their time", (await page.locator('[data-testid="message-time"]').count()) > 0);
  const appNotes = existsSync(path.join(secondDir, "app-notifications.jsonl")) ? readFileSync(path.join(secondDir, "app-notifications.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  check("completion and approval notifications recorded by kind", appNotes.some((n) => n.category === "done") && appNotes.some((n) => n.category === "approval") && appNotes.every((n) => !("body" in n)),
    appNotes.map((n) => n.category).join(","));

  // Path links with a line: the side pane opens at the line; the right-click menu goes through the workspace check.
  await turn("链接 SCENARIO_LINKS");
  const lineLink = page.locator('.messages .assistant-msg .file-link[data-line="2"]').last();
  check("path link keeps its line", await visible(lineLink));
  await lineLink.click();
  // The pane and its highlight arrive one after the other: wait for both (a slow CI runner showed the gap).
  const lineShown = async () => flat(await tid("file-line").textContent().catch(() => "")) === "第 2 行"
    && await page.evaluate(() => (CSS as unknown as { highlights: Map<string, unknown> }).highlights.has("heyclaude-line"));
  await waitFor("file pane at the line", lineShown, 10_000).catch(() => {});
  check("side pane shows the line", await lineShown());
  await lineLink.click({ button: "right" });
  await waitFor("file menu", async () => visible(tid("file-menu")), 5000);
  await tid("file-menu-editor").click();
  await lineLink.click({ button: "right" });
  await tid("file-menu-finder").click();
  await page.waitForTimeout(300);
  const actions = existsSync(path.join(secondDir, "file-actions.jsonl")) ? readFileSync(path.join(secondDir, "file-actions.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
  check("file menu opens in the editor at the line and shows in Finder (recorded)", actions.some((a) => a.action === "editor" && a.path === path.join(realpathSync(ws), "b.py") && a.line === 2)
    && actions.some((a) => a.action === "finder"), JSON.stringify(actions));
  check("file menu has no approval", !await visible(tid("approval-dock")));

  // The / menu: Claude Code's own commands, filtered as you type; choosing fills the box and sends nothing.
  await tid("composer-input").fill("/");
  await tid("command-picker").waitFor();
  const commandNames = await tid("command-picker").locator(".command-name").allInnerTexts();
  log(`slash commands offered: ${commandNames.length} (${commandNames.slice(0, 12).join(" ")})`);
  await tid("composer-input").fill("/comp");
  await waitFor("filtered commands", async () => (await tid("command-picker").locator(".command-name").first().innerText()) === "/compact");
  await shot("slash-menu");
  const userBefore = await page.locator(".user-msg").count();
  await tid("composer-input").press("Enter");
  check("the / menu lists Claude Code's commands, filters them and fills the chosen one without sending",
    commandNames.length > 3 && commandNames.includes("/compact") && await tid("composer-input").inputValue() === "/compact "
    && !await tid("command-picker").count() && await page.locator(".user-msg").count() === userBefore, commandNames.join(" "));
  await tid("composer-input").fill("/zz-no-such-command");
  check("no match says so", (await tid("command-picker").innerText()).includes("没有匹配的命令"));
  await tid("composer-input").press("Escape");
  check("Esc closes the / menu and keeps the text", !await tid("command-picker").count() && await tid("composer-input").inputValue() === "/zz-no-such-command");
  await tid("composer-input").fill("");

  // ⌘F: highlights, Enter jumps, folded calls open while they hold a match, Esc closes without stopping anything.
  const listsBefore = await page.locator(".operation-list .tool-body").count();
  await page.keyboard.press("Meta+f");
  await waitFor("find bar", async () => visible(tid("find-bar")), 5000);
  await tid("find-input").fill("x = 2");
  await waitFor("find count", async () => /^\d+\/\d+$/.test(flat(await tid("find-count").textContent())), 5000).catch(() => {});
  const count = flat(await tid("find-count").textContent());
  check("find counts matches, including inside folded calls", /^1\/\d+$/.test(count) && (await page.locator(".operation-list .tool-body").count()) > listsBefore, `${count} lists ${listsBefore}→${await page.locator(".operation-list .tool-body").count()}`);
  await tid("find-input").press("Enter");
  await page.waitForTimeout(200);
  check("Enter marks the current match", await page.evaluate(() => (CSS as unknown as { highlights: Map<string, unknown> }).highlights.has("heyclaude-find-current")));
  await tid("find-input").press("Escape");
  check("Esc closes find and its highlights", !await visible(tid("find-bar"))
    && await page.evaluate(() => !(CSS as unknown as { highlights: Map<string, unknown> }).highlights.has("heyclaude-find")) && (await page.locator(".operation-list .tool-body").count()) === listsBefore);

  // A press outside the bar closes it (like any popover); a press inside, on its own buttons, does not.
  await page.keyboard.press("Meta+f");
  await waitFor("find bar again", async () => visible(tid("find-bar")), 5000);
  await tid("find-input").fill("x = 2");
  await page.getByRole("button", { name: "下一个" }).click().catch(() => {});
  const stillOpen = await visible(tid("find-bar"));
  await page.locator(".composer textarea, .composer [contenteditable]").first().click();
  await page.waitForTimeout(150);
  check("find stays open for its own buttons and closes on a press elsewhere", stillOpen && !await visible(tid("find-bar"))
    && await page.evaluate(() => !(CSS as unknown as { highlights: Map<string, unknown> }).highlights.has("heyclaude-find")));

  // Menus never hold the page: a press elsewhere closes them and does what it would have done anyway, in one click.
  const menuOpen = (id: string) => page.evaluate(id => !!document.getElementById(id)?.matches(":popover-open"), id);
  if (await visible(tid("side-pane"))) await page.getByRole("button", { name: "关闭侧边面板" }).click();
  await page.getByRole("button", { name: "更多", exact: true }).click();
  const moreOpened = await menuOpen("more-menu");
  await tid("files-toggle").click();
  check("an open menu does not swallow the next click: 更多 closes and 文件 opens at once", moreOpened && !await menuOpen("more-menu") && await visible(tid("side-pane")),
    `opened ${moreOpened} still ${await menuOpen("more-menu")} pane ${await visible(tid("side-pane"))}`);
  await page.locator(".title-trigger").click();
  const titleOpened = await menuOpen("session-menu");
  await page.locator(".composer textarea").first().click();
  check("the session menu closes on a press in the composer, which takes the focus", titleOpened && !await menuOpen("session-menu")
    && await page.evaluate(() => document.activeElement?.matches(".composer textarea") === true));
  // The window's drag strips swallow real presses; while a menu is open they stop being drag strips, so a press there
  // reaches the page and closes it. (Playwright's synthetic clicks reach the page either way, so check the style.)
  const region = () => page.locator(".conv-header").evaluate(el => { const st = getComputedStyle(el); return st.getPropertyValue("app-region") || st.getPropertyValue("-webkit-app-region"); });
  const closedRegion = await region();
  await page.getByRole("button", { name: "更多", exact: true }).click();
  check("the header stops being a drag strip while a menu is open, and is one again after", closedRegion === "drag" && await region() === "no-drag",
    `${closedRegion} → ${await region()}`);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  check("switching to another app closes the menu", !await menuOpen("more-menu") && await region() === "drag");
  await page.getByRole("button", { name: "分组方式" }).click();
  const groupOpened = await visible(page.locator(".sidebar-tools .session-menu"));
  await page.locator(".conversation .messages, .conversation").first().click({ position: { x: 300, y: 300 } });
  check("the sidebar grouping menu closes on a press elsewhere", groupOpened && !await visible(page.locator(".sidebar-tools .session-menu")));
  await page.getByRole("button", { name: "更多", exact: true }).click();
  await page.locator(".sidebar .session-row").first().click();
  check("a press in the sidebar closes the menu and opens that conversation", !await menuOpen("more-menu"));
  await waitFor("back on the conversation", idle).catch(() => {});

  // 终止: one stuck command stops, the turn carries on.
  if (await visible(tid("side-pane"))) await page.getByRole("button", { name: "关闭侧边面板" }).click();
  // A list written in the turn before is still there while the next turn runs.
  await turn("列计划 SCENARIO_TODO");
  const groupCount = await tid("operation-group").count();
  await send("卡住的命令 SCENARIO_STOP_COMMAND");
  const stopStarted = Date.now();
  await waitFor("stop button", async () => {
    if (await visible(tid("approval-allow"))) await tid("approval-allow").click();
    return visible(tid("stop-command"));
  }, 20_000);
  const working = tid("working");
  const activeGroup = page.locator(".operation-group.single").last();
  const toggle = activeGroup.locator(".tool-head");
  check("single command is a plain row with running state", await activeGroup.evaluate(el => getComputedStyle(el).borderTopWidth === "0px")
    && (await toggle.textContent())!.includes("进行中") && await toggle.getAttribute("aria-expanded") === "false");
  check("one working timer follows the task list", await working.count() === 1 && await working.locator(".thinking span").count() === 3
    && await todos.evaluate(panel => panel.nextElementSibling?.getAttribute("data-testid") === "working"));
  await shot("18-working");
  await toggle.click();
  check("one click opens actual command details", await activeGroup.locator(".cmd").isVisible()
    && (await activeGroup.locator(".cmd").textContent())!.includes("sleep 40"));
  await page.emulateMedia({ colorScheme: "dark" });
  // The reading column inherits the body's animated background. Capture it after the theme transition.
  await page.waitForFunction(() => {
    const bg = getComputedStyle(document.body).backgroundColor.match(/\d+/g);
    return matchMedia("(prefers-color-scheme: dark)").matches && !!bg && bg.slice(0, 3).every(n => Number(n) < 50);
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".composer")!).backgroundColor === "rgb(37, 37, 37)");
  check("dark transcript, composer and task card use the dark palette", await todos.evaluate(el =>
    getComputedStyle(el).backgroundColor === "rgb(37, 37, 37)" && getComputedStyle(el).borderTopColor === "rgb(56, 56, 56)"));
  await shot("18-stop-command-dark");
  await page.emulateMedia({ colorScheme: "light" });
  check("expanded working row shows one 终止 per command", await activeGroup.locator('[data-testid="stop-command"]').count() === 1
    && !await working.locator('[data-testid="stop-command"]').count());
  await activeGroup.locator('[data-testid="stop-command"]').click();
  await waitFor("turn goes on after the stop", async () => (await reply()).includes("命令被终止后继续") && await idle(), 20_000);
  check("终止 stops one command and the turn continues", Date.now() - stopStarted < 30_000 && (await reply()).includes("用户在桌面端终止"), (await reply()).slice(0, 120));

  const stoppedGroup = tid("operation-group").last();
  check("finished command keeps its row and stopped badge", !await working.count() && await tid("operation-group").count() === groupCount + 1
    && await stoppedGroup.locator(".tool-head").count() === 1 && await visible(stoppedGroup.locator('[data-testid="stopped-badge"]')));

  // Draft per session: survives reloading the window; sending removes it.
  const draftSession = await sessionIdNow();
  const draftFile = path.join(secondDir, "drafts.json");
  // A draft reaches the disk after the renderer's 0.3 s debounce, an IPC hop and the main process's 0.8 s coalesced
  // write; on a slow runner that takes longer than any fixed pause, so wait for the file itself (bounded).
  const savedDrafts = () => { try { return readFileSync(draftFile, "utf8"); } catch { return ""; } };
  await tid("composer-input").fill("重载后还在的草稿");
  await waitFor("draft saved to disk", async () => savedDrafts().includes("重载后还在的草稿"), 10_000).catch(() => {});
  await page.reload();
  await page.waitForFunction(() => !!window.heyclaude);
  await page.evaluate((id) => window.heyclaude.openSession(id!), draftSession);
  await waitFor("draft restored", async () => (await tid("composer-input").inputValue().catch(() => "")) === "重载后还在的草稿", 10_000).catch(() => {});
  check("draft restored after reloading the window", (await tid("composer-input").inputValue()) === "重载后还在的草稿");
  check("drafts file is owner-only", existsSync(draftFile) && (statSync(draftFile).mode & 0o777) === 0o600);
  await tid("composer-input").fill("");
  await waitFor("cleared draft written", async () => existsSync(draftFile) && !savedDrafts().includes("重载后还在的草稿"), 10_000).catch(() => {});
  check("cleared draft is removed from disk", existsSync(draftFile) && !readFileSync(draftFile, "utf8").includes("重载后还在的草稿"));

  // Sidebar: by project, pin, export.
  await page.getByRole("button", { name: "分组方式" }).click();
  await tid("group-by-project").click();
  await waitFor("project groups", async () => (await page.locator(".project-group").count()) > 0, 5000).catch(() => {});
  check("sidebar groups by project", (await page.locator(".project-group .list-label").first().textContent())?.includes(path.basename(ws)) ?? false);
  await page.locator(".session-entry.active .session-menu-toggle").click();
  await tid("pin-session").click();
  await waitFor("pinned group", async () => flat(await page.locator(".session-group .list-label").first().textContent()).startsWith("置顶"), 5000).catch(() => {});
  check("pinned session on top", flat(await page.locator(".session-group .list-label").first().textContent()).startsWith("置顶"));
  await page.locator(".session-entry.active .session-menu-toggle").click();
  await shot("19-issue20-sidebar");
  await tid("export-session").click();
  await waitFor("export written", async () => existsSync(path.join(secondDir, "exports")) && readdirSync(path.join(secondDir, "exports")).length > 0, 5000).catch(() => {});
  const exported = existsSync(path.join(secondDir, "exports")) ? readdirSync(path.join(secondDir, "exports")).map((f) => readFileSync(path.join(secondDir, "exports", f), "utf8")).join("\n") : "";
  check("export is Markdown with folded calls and no credentials", exported.includes("<details>") && exported.includes("## 你") && !/"secret"\s*:|"resume"\s*:/.test(exported), `${exported.length} chars`);
  const project = page.locator(".project-group").first();
  await project.locator(".group-heading").click();
  await waitFor("group collapsed", async () => !await project.locator(".session-entry").count());
  await project.locator(".group-heading").click();
  await waitFor("group expanded", async () => !!await project.locator(".session-entry").count());
  await shot("sidebar-projects");
  await page.getByRole("button", { name: "分组方式" }).click();
  await tid("group-by-date").click();

  // Issue #21: a pasted image goes with the message (only its type and size stay here); 编辑重发 forks before a message.
  await waitFor("idle before the image", idle);
  await page.evaluate(async (b64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "截图.png", { type: "image/png" }));
    document.querySelector('[data-testid="composer-input"]')!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAAAAgABVKJPXQAAAABJRU5ErkJggg==");
  await waitFor("attachment", async () => (await page.locator(".attachment").count()) === 1, 5000).catch(() => {});
  check("a pasted image waits in the composer", (await page.locator(".attachment img").count()) === 1);
  await shot("20-image-attached");
  await turn("看图 SCENARIO_MARKDOWN");
  const imageRow = page.locator(".user-msg").last();
  check("the sent message shows the image's type and size", flat(await imageRow.locator('[data-testid="user-images"]').textContent().catch(() => "")).includes("图片 1×1PNG"));
  const savedFiles = readdirSync(path.join(secondDir, "sessions")).filter((f) => f.endsWith(".json") && f !== "index.json").map((f) => readFileSync(path.join(secondDir, "sessions", f), "utf8")).join("\n");
  check("no image bytes in the saved conversations", savedFiles.includes("\"images\"") && !savedFiles.includes("iVBORw0KGgo"));
  const sourceTitle = flat(await page.locator(".session-heading").textContent());
  await imageRow.hover();
  await imageRow.locator('[data-testid="fork-edit"]').click();
  await waitFor("fork popover", async () => visible(tid("fork-popover")), 5000);
  check("the fork popover names what is not carried over", /文件不会跟着回退.*撤销快照.*恢复凭据各自独立/.test(flat(await tid("fork-popover").textContent())));
  await shot("21-fork-popover");
  await tid("fork-confirm").click();
  await waitFor("forked session", async () => flat(await page.locator(".session-heading").textContent()).endsWith("（分叉）") && await idle(), 20_000).catch(() => {});
  check("编辑重发 opens a fork with the message back in the composer",
    flat(await page.locator(".session-heading").textContent()) === `${sourceTitle}（分叉）` && (await tid("composer-input").inputValue()) === "看图 SCENARIO_MARKDOWN",
    `${flat(await page.locator(".session-heading").textContent())} / ${await tid("composer-input").inputValue()}`);
  check("the fork says what it does not carry over", flat(await page.locator(".notice-msg").last().textContent()).includes("文件不会跟着回退")
    && (await page.locator(".user-msg").count()) > 0 && !(await page.locator(".user-msg").last().textContent())?.includes("看图"));
  await shot("22-forked");
  check("fork uses the source server", await page.locator(".conn-server").textContent() === "测试乙");
  const forkReply = await turn("改过的问题 SCENARIO_MARKDOWN");
  check("the fork answers", forkReply.includes("项目阅读记录"), forkReply.slice(0, 80));

  // sidebar search + dark mode
  await page.getByRole("button", { name: "搜索会话", exact: true }).click();
  await tid("sidebar-search").fill("SCENARIO");
  await page.waitForTimeout(300);
  check("sidebar search finds the session", (await page.locator(".session-row").count()) >= 1);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await shot("13-dark");
  await page.emulateMedia({ colorScheme: "light" });

  // The local history stays readable if its binding is edited or removed in settings.
  await side.selectOption("first");
  const task = await page.evaluate(workspace => window.heyclaude.saveTask({ title: "连接测试", prompt: "检查", workspace,
    schedule: { type: "once", at: Date.now() + 86400000 }, mode: "ask", enabled: false }), ws);
  check("panel task is bound to the default, independently of the conversation", task.connectionId === "first");
  await side.selectOption("second");
  await page.evaluate(async ({ id, changedUrl }) => {
    const api = window.heyclaude;
    const settings = await api.getSettings();
    const moved = settings.connections!.map(c => c.kind === "direct" && c.id === "second" ? { ...c, serverUrl: changedUrl } : c);
    const blocked = await api.saveSettings({ connections: moved }).then(() => false, () => true);
    if (!blocked) throw new Error("有在线会话的服务器地址不应被替换");
    for (const s of await api.listSessions()) if (s.online) await api.disconnectSession(s.id, "second");
    await api.saveSettings({ connections: moved });
    await api.openSession(id);
  }, { id: draftSession!, changedUrl: stack.serverUrl });
  await waitFor("original address in history notice", async () => visible(page.locator(".notice-msg").filter({ hasText: second.serverUrl }).filter({ hasText: "已更改" })));
  check("a moved server leaves history readable without resume or fork", await replies() > 0 && !await visible(tid("continue-session")) && !await visible(tid("fork-edit")));
  const blocked = await page.evaluate(async taskId => {
    const api = window.heyclaude;
    const settings = await api.getSettings();
    await api.saveSettings({ selectedConnectionId: "first" });
    for (const s of await api.listSessions()) if (s.online) await api.disconnectSession(s.id, "first");
    await api.saveSettings({ connections: settings.connections!.filter(c => c.id !== "first"), selectedConnectionId: "second" });
    return api.runTaskNow(taskId).then(() => false, () => true);
  }, task.id);
  check("removed task stays outside current scheduler", blocked && !(await page.evaluate(() => window.heyclaude.listTasks())).tasks.some(t => t.id === task.id));
  await side.selectOption(":history");
  await page.getByRole("dialog").getByText("旧会话 first").waitFor();
  check("removed connection retains archived sessions", await visible(page.getByRole("dialog").getByText("旧会话 first")));

} catch (e) {
  const location = (e as Error).stack?.match(/ui\.e2e\.ts:\d+:\d+/g)?.join(", ");
  check("run completed at " + (location ?? "unknown"), false);
  await shot("error");
} finally {
  if (errors.length) log(`renderer errors: ${errors.length}`);
  await app.close().catch(() => {});
  await stopStacks();
  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed${failed.length ? `; failed: ${failed.map(([n]) => n).join(", ")}` : ""}`);
  process.exitCode = failed.length || errors.length ? 1 : 0;
  if (process.exitCode) console.log(`screenshots kept in ${shots}`);
  else if (!process.env.HC_SHOTS_DIR) rmSync(shots, { recursive: true, force: true });
}
