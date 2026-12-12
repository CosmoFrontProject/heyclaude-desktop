import { chromium, type Browser, type Page } from "playwright-core";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { PhoneFrame } from "../src/shared/mobile-protocol";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error();
  await new Promise<void>(r => server.close(() => r()));
  return addr.port;
}
async function main() {
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const tmp = await mkdtemp(join(tmpdir(), "heyclaude-phone-test-"));
  let child: ChildProcess | undefined, browser: Browser | undefined, code = "", codes = 0;
  let stage = "启动", check = "";
  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  const until = async (fn: () => boolean) => {
    for (let n = 0; n < 200; n++) { if (fn()) return; await wait(50); }
    throw new Error();
  };
  const debug = async (action: string) => {
    const result = await fetch(base + "/debug/" + action, { method: "POST" });
    if (!result.ok) throw new Error();
  };
  const start = async (repeatFixture = true) => {
    const before = codes;
    // 网关的示例会话没有磁盘记录，键含启动毫秒。仅固定初始化时钟，让两次启动表示同一批记录。
    // 开始监听即恢复真实时钟；后续配对码、设备、流式事件和重连都走真实的模拟网关。
    const clock = join(tmp, "fixture-clock.cjs");
    await writeFile(clock, `const http = require("node:http");
const now = Date.now, listen = http.Server.prototype.listen;
Date.now = () => ${fixtureTime};
http.Server.prototype.listen = function (...args) {
  Date.now = now;
  http.Server.prototype.listen = listen;
  return listen.apply(this, args);
};`);
    child = spawn("npx", ["--no-install", "tsx", ...(repeatFixture ? ["--require", clock] : []), "scripts/mobile-mock.ts", "--port", String(port),
      "--host", "127.0.0.1", "--static", "out/renderer"], { detached: true, stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } });
    createInterface({ input: child.stdout! }).on("line", line => {
      const match = line.match(/^\s*http:\/\/localhost:\d+\/#pair=([\w-]+)\s*$/);
      if (match) { code = match[1]; codes++; }
    });
    await until(() => codes > before);
  };
  const fixtureTime = Date.now();
  const stop = async () => {
    const processToStop = child; child = undefined;
    if (!processToStop?.pid || processToStop.exitCode !== null || processToStop.signalCode) return;
    const ended = once(processToStop, "exit");
    process.kill(-processToStop.pid, "SIGTERM"); await ended;
  };
  async function step(label: string, fn: () => Promise<void>) {
    stage = label; check = ""; await fn(); process.stdout.write("通过 · " + label + "\n");
  }
  try {
    await start();
    browser = await chromium.launch({ channel: "chrome", headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors: string[] = [];
    page.on("pageerror", () => errors.push("页面错误"));
    let jpeg: string | undefined, opens = 0;
    page.on("websocket", ws => ws.on("framesent", frame => {
      const data: PhoneFrame = JSON.parse(String(frame.payload));
      if (data.type !== "call") return;
      if (data.method === "session.send") jpeg = data.params.images?.[0]?.data ?? jpeg;
      if (data.method === "session.open") opens++;
    }));
    const rows = page.locator(".session-row");
    const pairPage = async () => {
      await page.goto(base + "/#pair=" + code);
      await rows.first().waitFor();
      if (!await page.evaluate(() => !location.hash && !!localStorage.getItem("heyclaude.device"))) throw new Error();
    };
    const back = async () => { await page.getByRole("button", { name: "返回会话列表" }).click(); await rows.first().waitFor(); };
    const send = async (text: string) => {
      await page.getByRole("textbox", { name: "消息", exact: true }).fill(text);
      await page.getByRole("button", { name: "发送", exact: true }).click();
    };
    const idle = () => page.locator(".session-head small").filter({ hasText: "已连接" }).waitFor();
    const noOverflow = async (p: Page) => {
      if (!await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector(".phone-app")!.scrollWidth <= innerWidth)) throw new Error();
    };
    await step("01 配对与列表排序", async () => {
      await pairPage(); if (!await rows.first().locator("b").isVisible()) throw new Error();
    });
    await step("02 会话历史和差异", async () => {
      await rows.filter({ hasText: "修配置解析" }).click();
      await page.locator(".user-msg").first().waitFor();
      await page.locator(".operation-summary").click();
      await page.locator(".operation-list .tool-head").last().click();
      await page.locator(".diff").first().waitFor();
      await back();
    });
    await step("03 审批", async () => {
      await rows.filter({ hasText: "跑一下测试" }).click();
      await page.locator(".phone-dock").waitFor();
      if (await page.evaluate(() => !!document.activeElement?.closest(".phone-dock"))) throw new Error();
      const allow = page.getByRole("button", { name: "允许", exact: true });
      await page.waitForFunction(() => !document.querySelector(".phone-dock fieldset:disabled"));
      await allow.press("Enter"); await allow.press("Space");
      if (!await allow.isEnabled()) throw new Error();
      await allow.click();
      await page.locator(".phone-dock").waitFor({ state: "hidden" }); await idle();
    });
    await step("04 回答提问", async () => {
      await send("提问"); await page.locator(".phone-dock input[type=radio]").first().check();
      await page.getByTestId("approval-answer").click();
      await page.locator(".phone-dock").waitFor({ state: "hidden" }); await idle();
    });
    await step("05 审阅计划", async () => {
      await send("计划"); await page.getByTestId("approval-plan-allow").click();
      await page.locator(".phone-dock").waitFor({ state: "hidden" }); await idle();
    });
    await step("06 图片重新编码与尺寸", async () => {
      const png = await page.evaluate(() => {
        const canvas = document.createElement("canvas"); canvas.width = 3000; canvas.height = 1500;
        return canvas.toDataURL("image/png").split(",")[1];
      });
      await page.locator("input[type=file]").setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: Buffer.from(png,"base64") });
      await page.locator(".phone-images img").waitFor(); await page.getByRole("button", { name: "发送", exact: true }).click();
      await until(() => !!jpeg);
      if (!await page.evaluate(async data => {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        const image = await createImageBitmap(new Blob([bytes]));
        const ok = bytes[0] === 255 && bytes[1] === 216 && image.width === 2000 && image.height === 1000;
        image.close(); return ok;
      }, jpeg!)) throw new Error();
      await back();
    });
    await step("07 继续保存记录", async () => {
      await rows.filter({ hasText: "账单服务" }).click(); await page.getByRole("button", { name: "继续", exact: true }).click();
      await idle(); await send("验证"); await page.locator(".phone-working").waitFor(); await back();
    });
    await step("08 新建会话", async () => {
      await page.getByRole("button", { name: "新建" }).click();
      for (const label of ["服务器", "最近文件夹", "审批模式"]) {
        check = label;
        await page.getByLabel(label, { exact: true }).selectOption({ index: label === "最近文件夹" ? 0 : 1 });
        if (label === "审批模式") await page.getByLabel("模型", { exact: true }).selectOption({ index: 1 });
        await page.getByRole("button", { name: "下一步" }).click();
      }
      check = "发送第一条";
      await page.getByLabel("第一条消息").fill("测试会话"); await page.getByRole("button", { name: "发送" }).click();
      check = "新会话快照";
      await page.locator(".session-head").waitFor(); await page.locator(".user-msg").first().waitFor();
    });
    await step("09 撤销", async () => {
      await debug("revoke"); await page.getByText(/已被撤销或失效/).waitFor();
      if (!await page.evaluate(() => !localStorage.getItem("heyclaude.device"))) throw new Error();
    });
    await step("10 重连并恢复打开的会话", async () => {
      const before = codes; await debug("pair"); await until(() => codes > before); await pairPage();
      await rows.filter({ hasText: "公式和流程图" }).click(); await page.locator(".assistant-msg").first().waitFor();
      check = "首次渲染公式";
      await page.locator(".katex").first().waitFor();
      check = "首次渲染流程图";
      await page.getByTestId("diagram").first().waitFor();
      check = "恢复会话键";
      const key = await page.evaluate(() => history.state.mobileRoute.key);
      const count = opens; await stop(); await page.getByText(/电脑可能睡眠/).waitFor(); await start();
      await until(() => opens > count); await idle(); await page.locator(".assistant-msg").first().waitFor();
      if (!await page.evaluate(k => history.state.mobileRoute.key === k, key)) throw new Error();
    });
    await step("深色、窄屏与横屏", async () => {
      check = "恢复后的公式";
      await page.locator(".katex").first().waitFor(); check = "恢复后的流程图"; await page.getByTestId("diagram").first().waitFor();
      check = "横向溢出";
      await mkdir("test-results/mobile", { recursive: true }); await page.emulateMedia({ colorScheme: "dark" });
      await noOverflow(page); await page.screenshot({ path: "test-results/mobile/dark.png" });
      await page.setViewportSize({ width: 360, height: 740 }); await noOverflow(page);
      await page.setViewportSize({ width: 844, height: 390 }); await noOverflow(page);
      if (errors.length) throw new Error();
    });
    await step("横屏审批按钮可见", async () => {
      // 新开一个横屏上下文：移动端仿真下中途 setViewportSize 的截图会平铺重复，不可信。
      check = "打开横屏页面";
      const device = await page.evaluate(() => localStorage.getItem("heyclaude.device"));
      const wide = await browser!.newContext({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3, colorScheme: "dark" });
      await wide.addInitScript(d => { if (d) localStorage.setItem("heyclaude.device", d); }, device);
      const land = await wide.newPage(); land.setDefaultTimeout(10000);
      await land.goto(base + "/"); await land.locator(".session-row").first().click();
      check = "触发审批";
      await land.getByRole("textbox", { name: "消息", exact: true }).fill("跑个命令");
      await land.getByRole("button", { name: "发送", exact: true }).click();
      const allow = land.locator(".phone-dock").getByRole("button", { name: "允许", exact: true });
      const deny = land.locator(".phone-dock").getByRole("button", { name: "拒绝", exact: true });
      await allow.waitFor();
      check = "按钮在可视区域内";
      for (const button of [allow, deny]) {
        const box = await button.boundingBox();
        if (!box || box.y < 0 || box.y + box.height > 390) throw new Error();
      }
      await noOverflow(land);
      await land.screenshot({ path: "test-results/mobile/landscape.png" });
      await wide.close();
    });
    await step("原记录消失时返回列表", async () => {
      await stop(); await page.getByText(/电脑可能睡眠/).waitFor(); await start(false);
      await rows.first().waitFor(); await page.getByRole("status").filter({ hasText: "原会话已不存在" }).waitFor();
    });
  } catch {
    // Playwright 的原始错误可能包含配对地址、输入文本或完整 DOM。
    process.stderr.write("失败 · " + stage + (check ? " · " + check : "") + "\n"); process.exitCode = 1;
  } finally { await browser?.close(); await stop(); await rm(tmp, { recursive: true, force: true }); }
}
void main().catch(() => { process.stderr.write("失败 · 测试环境\n"); process.exitCode = 1; });
