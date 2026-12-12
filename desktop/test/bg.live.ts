// Live check with the real model: background task, monitor, wakeup. Spends some API money.
//   npx electron-vite build && npx tsx test/bg.live.ts
// Set HC_BASE_URL to the test gateway.
import { _electron as electron } from "playwright-core";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os"; import path from "node:path"; import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const apiBaseUrl = process.env.HC_BASE_URL;
if (!apiBaseUrl) throw new Error("HC_BASE_URL is required for this live test");
mkdirSync("/tmp/hc-shots", { recursive: true });
const userData = mkdtempSync(path.join(os.tmpdir(), "hc-userdata-"));
const ws = mkdtempSync(path.join(os.tmpdir(), "hc-ws-"));
writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ serverUrl: process.env.HEYCLAUDE_SERVER ?? "ws://127.0.0.1:18787", apiBaseUrl, mode: "auto", lastWorkspace: ws }));
const env = { ...process.env, HEYCLAUDE_USER_DATA: userData } as Record<string, string>; delete env.ANTHROPIC_BASE_URL;
const app = await electron.launch({ executablePath: require("electron"), args: [path.resolve(".")], env });
const page = await app.firstWindow();
const log = (s: string) => console.log(`[${new Date().toLocaleTimeString()}] ${s}`);
// Idle = the composer offers "send", not "interrupt" (status dots also appear in the sidebar and header).
const idle = async () => (await page.locator('[data-testid="interrupt"]').count()) === 0 && (await page.locator('[data-testid="send"]').count()) > 0;
async function waitFor(what: string, cond: () => Promise<boolean>, ms = 180_000) {
  const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cond()) return; await page.waitForTimeout(500); }
  throw new Error(`timed out: ${what}`);
}
const events = () => page.locator(".event-msg").count();
const tools = async () => (await page.locator('[data-testid="operation-group"]').allTextContents()).map((t) => t.replace(/\s+/g, " ").trim());
const reply = async () => (await page.locator(".assistant-msg").last().textContent())?.trim().slice(0, 300);
async function turn(prompt: string, expectEvents: number, extra?: () => Promise<void>) {
  const e0 = await events();
  await waitFor("idle", idle);
  await page.fill('[data-testid="composer-input"]', prompt); await page.press('[data-testid="composer-input"]', "Enter");
  log(`sent: ${prompt}`);
  await page.waitForTimeout(1500);
  if (extra) await extra();
  await waitFor(`${expectEvents} event(s) handled`, async () => (await events()) - e0 >= expectEvents && await idle());
  log(`events: ${(await page.locator(".event-msg").allTextContents()).slice(e0).map((t) => t.replace(/\s+/g, " ").slice(0, 100)).join(" | ")}`);
  log(`reply: ${await reply()}`);
}
try {
  await page.click('.welcome .primary:has-text("继续在")');
  await page.waitForSelector(".dot.ready", { timeout: 30_000 });
  await turn("在后台运行 `sleep 6 && echo done-building`，结束后告诉我它输出了什么。不要轮询。", 1);
  await turn("用 monitor 监视 `for i in 1 2 3; do echo step $i; sleep 1; done`，它结束后用一句话总结看到了什么。", 2);
  await turn("预约 2 分钟后唤醒你自己，醒来后检查工作目录里有没有 wake.txt，有就读出内容。现在只预约，别的不做。", 1, async () => {
    await waitFor("wake chip", async () => (await page.locator(".background-chip").count()) > 0 && await idle(), 120_000);
    log(`wake chip: ${(await page.locator(".background-chip").textContent())?.replace(/\s+/g, " ")}`);
    writeFileSync(path.join(ws, "wake.txt"), "the build is green\n");
    await page.click(".background-chip");
    await page.locator('[data-testid="side-pane"] >> text=现在唤醒').click();
    log("clicked 现在唤醒");
  });
  log(`all tool calls:\n    ${(await tools()).join("\n    ")}`);
  const costs = await page.locator(".turn-end").allTextContents();
  log(`turn costs: ${costs.join(", ")}`);
  await page.screenshot({ path: "/tmp/hc-shots/live-bg.png" });
} catch (e) { console.error("LIVE FAILED:", e); await page.screenshot({ path: "/tmp/hc-shots/live-error.png" }); process.exitCode = 1; }
finally { await app.close(); }
