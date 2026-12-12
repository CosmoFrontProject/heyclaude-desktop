// 真网关（desktop/src/main/mobile 的 HTTP、WebSocket、配对、认证）+ 构建好的手机页面，用无头 Chrome 对接一遍。
// 会话来源是假的 MobileHost，不连服务器、不碰真实会话。先 `npm run build`，再 `npx tsx test/mobile-web-gateway.e2e.ts`。
// 只输出步骤名；不打印配对码、令牌或消息内容。
import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { chromium, type Browser } from "playwright-core";
import { Devices } from "../src/main/mobile/devices";
import { Pairing } from "../src/main/mobile/pairing";
import { Gateway } from "../src/main/mobile/gateway";
import { MobileFailure } from "../src/main/mobile/calls";
import { createMobileServer } from "../src/main/mobile/server";
import type { MobileHost } from "../src/main/mobile/host";
import { MOBILE_PROTOCOL, type SessionSnapshot } from "../src/shared/mobile-protocol";
import type { ChatItem, ToolItem } from "../src/shared/types";

const now = Date.now();
const tool: ToolItem = { kind: "tool", id: "tool-1", name: "bash", input: { command: "npm test", description: "运行全部测试" }, status: "awaiting", reason: "需要你确认才能运行命令", at: now };
const items: ChatItem[] = [
  { kind: "user", id: "u1", text: "把测试跑一遍", at: now - 2000 } as ChatItem,
  { kind: "assistant", id: "a1", text: "面积公式：$$A = \\pi r^2$$\n\n```mermaid\nflowchart LR\n  手机 --> 网关 --> 会话\n```", at: now - 1000 },
  tool,
];
const meta = { id: "srv-session", localId: "local-1", workspace: "/Users/test/project", model: "claude", createdAt: now - 60_000, updatedAt: now, title: "跑一下测试", connectionId: "srv" };
const snapshot = (): SessionSnapshot => ({ key: "local-1", serverId: "srv", meta, items, status: "ready", live: true, aux: { tasks: [] } });
const decisions: string[] = [];
let gateway: Gateway;
const host: MobileHost = {
  desktop: { name: "测试电脑", appVersion: "test", protocol: MOBILE_PROTOCOL },
  list: () => ({ servers: [{ id: "srv", name: "家里的服务器" }], sessions: [{ ...meta, key: "local-1", serverId: "srv", needsInput: tool.status === "awaiting" }] }),
  open: key => { if (key !== "local-1") throw new MobileFailure("not_found", "找不到这个会话"); return snapshot(); },
  availability: async s => s, resume: async () => snapshot(), create: async () => snapshot(), recent: () => [],
  live: key => {
    if (key !== "local-1") throw new MobileFailure("not_found", "找不到这个会话");
    return {
      meta, items, awaitingInput: (id: string) => id === tool.id && tool.status === "awaiting",
      decide: (id: string, decision: string) => {
        decisions.push(decision); tool.status = "done"; tool.decidedBy = "user";
        gateway.event("local-1", { type: "session.item", key: "local-1", item: { ...tool } });
      },
    } as unknown as ReturnType<MobileHost["live"]>;
  },
  changed: () => gateway.sessionsChanged(),
};

const dir = mkdtempSync(path.join(os.tmpdir(), "hc-mobile-web-gw-"));
const devices = new Devices(dir), pairing = new Pairing();
gateway = new Gateway(host, devices, () => {});
const hosts = new Set(["127.0.0.1"]);
const http = createMobileServer({ root: path.resolve("out/renderer"), hosts, gateway, devices, pairing, changed() {} });
const server = http.listener();
server.listen(0, "127.0.0.1"); await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

let browser: Browser | undefined, stage = "";
const step = async (label: string, fn: () => Promise<void>) => { stage = label; await fn(); process.stdout.write("通过 · " + label + "\n"); };
try {
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
  const page = await context.newPage(); page.setDefaultTimeout(10_000);
  const problems: string[] = [];
  page.on("pageerror", () => problems.push("页面错误"));
  page.on("console", m => { if (m.type() === "error") problems.push("控制台错误"); });
  await step("真网关发出页面和 CSP 头", async () => {
    const res = await page.goto(base + "/");
    if (!res || res.status() !== 200 || !/frame-ancestors 'none'/.test(res.headers()["content-security-policy"] ?? "")) throw new Error();
    const manifest = await page.request.get(base + "/mobile/manifest.webmanifest");
    if (manifest.status() !== 200) throw new Error();
  });
  await step("扫码配对", async () => {
    const { code } = pairing.issue();
    await page.goto(base + "/#pair=" + code);
    await page.locator(".session-row").first().waitFor();
    if (!await page.evaluate(() => !location.hash && !!localStorage.getItem("heyclaude.device"))) throw new Error();
    if (devices.list().length !== 1) throw new Error();
  });
  await step("打开会话：公式、流程图、审批卡片", async () => {
    await page.locator(".session-row").first().click();
    await page.locator(".katex").first().waitFor();
    await page.getByTestId("diagram").first().waitFor();
    await page.locator(".phone-dock").getByRole("button", { name: "允许", exact: true }).waitFor();
  });
  await step("批准经真网关送达，卡片消失", async () => {
    await page.waitForTimeout(700); // 卡片出现后的防误触延迟
    await page.locator(".phone-dock").getByRole("button", { name: "允许", exact: true }).click();
    await page.locator(".phone-dock").waitFor({ state: "detached" });
    if (decisions.join() !== "allow") throw new Error();
  });
  await step("撤销：先 revoked 再 4401，页面回到扫码提示", async () => {
    gateway.revoke(devices.list()[0].deviceId);
    await page.getByText(/重新扫码/).first().waitFor();
    if (await page.evaluate(() => localStorage.getItem("heyclaude.device"))) throw new Error();
  });
  await step("没有页面或控制台错误", async () => { if (problems.length) throw new Error(problems.join("、")); });
} catch (e) {
  process.stderr.write("失败 · " + stage + (e instanceof Error && /错误/.test(e.message) ? " · " + e.message : "") + "\n");
  process.exitCode = 1;
} finally {
  await browser?.close(); gateway.stop(); http.close(); rmSync(dir, { recursive: true, force: true });
}
