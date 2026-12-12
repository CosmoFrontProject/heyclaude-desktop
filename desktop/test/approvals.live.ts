// Live check with the real model of native Claude Code approvals: ask mode, native plan mode, AskUserQuestion.
//   npx electron-vite build && npx tsx test/approvals.live.ts   (spends some API money)
// Set HC_BASE_URL to the test gateway.
import { _electron as electron, type Locator } from "playwright-core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os"; import path from "node:path"; import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const apiBaseUrl = process.env.HC_BASE_URL;
if (!apiBaseUrl) throw new Error("HC_BASE_URL is required for this live test");
mkdirSync("/tmp/hc-shots", { recursive: true });
const userData = mkdtempSync(path.join(os.tmpdir(), "hc-userdata-"));
const ws = mkdtempSync(path.join(os.tmpdir(), "hc-ws-"));
writeFileSync(path.join(ws, "b.py"), "x = 1\nprint(x)\n");
writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ serverUrl: process.env.HEYCLAUDE_SERVER ?? "ws://127.0.0.1:18787", apiBaseUrl, mode: "ask", lastWorkspace: ws }));
const env = { ...process.env, HEYCLAUDE_USER_DATA: userData } as Record<string, string>; delete env.ANTHROPIC_BASE_URL;
const app = await electron.launch({ executablePath: require("electron"), args: [path.resolve(".")], env });
const page = await app.firstWindow();
const log = (s: string) => console.log(`[${new Date().toLocaleTimeString()}] ${s}`);
const flat = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
const idle = async () => (await tid("interrupt").count()) === 0 && (await tid("send").count()) > 0;
const reply = async () => (await page.locator(".assistant-msg").count()) ? flat(await page.locator(".assistant-msg").last().textContent()) : "";
async function waitFor(what: string, cond: () => Promise<boolean>, ms = 180_000) {
  const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cond()) return; await page.waitForTimeout(400); }
  throw new Error(`timed out: ${what}`);
}
async function turn(prompt: string, onDock: (dock: Locator, n: number) => Promise<void>) {
  await waitFor("idle", idle);
  const before = await page.locator(".assistant-msg").count();
  await tid("composer-input").fill(prompt); await tid("composer-input").press("Enter");
  log(`sent: ${prompt}`);
  let n = 0;
  await page.waitForTimeout(1500);
  await waitFor("turn end", async () => {
    if (await tid("approval-dock").count() && await tid("approval-dock").isVisible()) { n++; await onDock(tid("approval-dock"), n); await page.waitForTimeout(800); }
    return await idle() && (await page.locator(".assistant-msg").count()) > before;
  });
  log(`reply: ${(await reply()).slice(0, 200)}`);
}
try {
  await page.click('.welcome .primary:has-text("继续在")');
  await waitFor("connected", async () => (await page.locator(".conn", { hasText: "已连接" }).count()) > 0 && await idle(), 30_000);
  log(`mode: ${flat(await tid("mode-menu").textContent())}`);
  // 1. ask mode: the edit must wait for an approval that Claude Code raised
  await turn("把 b.py 里的 x = 1 改成 x = 7，只改这一处，不用运行。", async (dock, n) => {
    log(`  dock ${n}: ${flat(await dock.textContent()).slice(0, 220)}`);
    log(`  b.py before approving: ${JSON.stringify(readFileSync(path.join(ws, "b.py"), "utf8").split("\n")[0])}`);
    if (n === 1) await page.screenshot({ path: "/tmp/hc-shots/live-ask-dock.png" });
    await tid("approval-allow").click();
  });
  log(`b.py after: ${JSON.stringify(readFileSync(path.join(ws, "b.py"), "utf8").split("\n")[0])}`);
  // 2. native plan mode
  await tid("mode-menu").click(); await page.locator('[role="menuitemradio"]:has-text("计划")').click();
  await turn("计划：给 b.py 加一行 print('done')。先调查再给出计划，批准后执行。", async (dock, n) => {
    const text = flat(await dock.textContent());
    log(`  dock ${n}: ${text.slice(0, 260)}`);
    if (await tid("approval-plan-allow").count()) { await page.screenshot({ path: "/tmp/hc-shots/live-plan-dock.png" }); await tid("approval-plan-allow").click(); }
    else await tid("approval-allow").click();
  });
  log(`mode after plan: ${flat(await tid("mode-menu").textContent())}`);
  log(`b.py after plan: ${JSON.stringify(readFileSync(path.join(ws, "b.py"), "utf8"))}`);
  // 3. native AskUserQuestion
  await turn("我想给这个项目加一个配置文件，但格式我还没定。请用 AskUserQuestion 问我选 JSON 还是 YAML，问完先别动手，只复述我的选择。", async (dock, n) => {
    log(`  dock ${n}: ${flat(await dock.textContent()).slice(0, 220)}`);
    const opt = dock.locator(".option-label", { hasText: /^YAML$/ }).first();
    if (await opt.count()) { await opt.click(); await tid("approval-answer").click(); } else await tid("approval-deny").click();
  });
  log(`turn costs: ${(await page.locator(".turn-end, .turn-footer, [class*=turn-end]").allTextContents()).map(flat).join(" | ")}`);
} catch (e) { console.error("LIVE FAILED:", e); await page.screenshot({ path: "/tmp/hc-shots/live-error.png" }); process.exitCode = 1; }
finally { await app.close(); }
