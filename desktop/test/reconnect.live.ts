// Live check: kill the real SSH tunnel while the agent waits for a foreground command, bring it back, and the turn
// must finish with the command having run once. Needs the tunnel on 18787 (this script restarts it). Spends API money.
// Set HC_BASE_URL to the test gateway and HEYCLAUDE_SSH_HOST to the test SSH alias.
import { _electron as electron } from "playwright-core";
import { execFileSync, execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os"; import path from "node:path"; import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const apiBaseUrl = process.env.HC_BASE_URL;
if (!apiBaseUrl) throw new Error("HC_BASE_URL is required for this live test");
mkdirSync("/tmp/hc-shots", { recursive: true });
const PORT = 18787, HOST = process.env.HEYCLAUDE_SSH_HOST;
if (!HOST) throw new Error("HEYCLAUDE_SSH_HOST is required");
const tunnelPids = () => execSync(`lsof -nP -iTCP:${PORT} -sTCP:LISTEN -t || true`).toString().trim().split("\n").filter(Boolean);
const openTunnel = () => execFileSync("ssh", ["-f", "-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-L", `${PORT}:127.0.0.1:8787`, "--", HOST]);
const killTunnel = () => { for (const pid of tunnelPids()) process.kill(Number(pid), "SIGTERM"); };
if (!tunnelPids().length) openTunnel();
const userData = mkdtempSync(path.join(os.tmpdir(), "hc-userdata-"));
const ws = mkdtempSync(path.join(os.tmpdir(), "hc-ws-"));
writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ serverUrl: `ws://127.0.0.1:${PORT}`, apiBaseUrl, mode: "auto", lastWorkspace: ws }));
const env = { ...process.env, HEYCLAUDE_USER_DATA: userData } as Record<string, string>; delete env.ANTHROPIC_BASE_URL;
const app = await electron.launch({ executablePath: require("electron"), args: [path.resolve(".")], env });
const page = await app.firstWindow();
const log = (s: string) => console.log(`[${new Date().toLocaleTimeString()}] ${s}`);
const flat = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();
const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
const idle = async () => (await tid("interrupt").count()) === 0 && (await tid("send").count()) > 0;
const header = async () => flat(await page.locator(".conn").first().textContent());
async function waitFor(what: string, cond: () => Promise<boolean>, ms = 180_000) {
  const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cond()) return; await page.waitForTimeout(300); }
  throw new Error(`timed out: ${what}`);
}
try {
  await page.click('.welcome .primary:has-text("继续在")');
  await waitFor("connected", async () => (await header()).includes("已连接") && await idle(), 30_000);
  await tid("composer-input").fill("在前台运行 `sleep 12; echo after-sleep >> ran.log; echo after-sleep`（不要放后台），然后告诉我输出了什么。");
  await tid("composer-input").press("Enter");
  log("sent; waiting for the command to start");
  await waitFor("bash running", async () => (await page.locator("text=sleep 12").count()) > 0, 120_000);
  await page.waitForTimeout(3000);
  killTunnel();
  log(`tunnel killed; header: ${await header()}`);
  await page.waitForTimeout(12_000);
  log(`after 12 s offline; header: ${await header()}`);
  await page.screenshot({ path: "/tmp/hc-shots/live-offline.png" });
  openTunnel();
  log("tunnel reopened");
  await waitFor("reply after reconnect", async () => await idle() && (await page.locator(".assistant-msg").count()) > 0, 120_000);
  log(`header: ${await header()}`);
  log(`reply: ${flat(await page.locator(".assistant-msg").last().textContent()).slice(0, 200)}`);
  log(`ran.log lines (command executions): ${execSync(`wc -l < "${path.join(ws, "ran.log")}" 2>/dev/null || echo 0`).toString().trim()}`);
  log(`notices: ${(await page.locator(".notice-msg, .toast").allTextContents()).map(flat).join(" | ")}`);
  await page.screenshot({ path: "/tmp/hc-shots/live-reconnected.png" });
} catch (e) { console.error("LIVE FAILED:", e); await page.screenshot({ path: "/tmp/hc-shots/live-error.png" }); process.exitCode = 1; }
finally { await app.close(); if (!tunnelPids().length) openTunnel(); }
