// Drives the built app to exercise scheduled tasks against the scripted mock (see README).
//   npx electron-vite build && npx tsx test/schedule.e2e.ts
import { _electron as electron } from "playwright-core";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startE2EStack } from "./fixtures/e2e-stack";
import { createRequire } from "node:module";

const stack = await startE2EStack();
const require = createRequire(import.meta.url);
const shots = "/tmp/hc-shots";
mkdirSync(shots, { recursive: true });
const userData = mkdtempSync(path.join(os.tmpdir(), "hc-userdata-"));
const ws = mkdtempSync(path.join(os.tmpdir(), "hc-ws-"));
writeFileSync(path.join(ws, "a.txt"), "hello\n");
writeFileSync(path.join(ws, "b.py"), "x = 1\nprint(x)\n");
writeFileSync(path.join(userData, "settings.json"), JSON.stringify({
  connections: [{ id: "test-schedule", name: "定时测试", kind: "direct", testLoopback: true, authMode: "api-key", serverUrl: stack.serverUrl, apiBaseUrl: stack.mockUrl }], mode: "auto", lastWorkspace: ws,
}));
// A daily task last due three days ago at 09:00: the app was "closed" since then.
const due = new Date(); due.setDate(due.getDate() - 3); due.setHours(9, 0, 0, 0);
writeFileSync(path.join(userData, "schedules.json"), JSON.stringify({
  prefs: { keepAwake: false },
  tasks: [
    { id: "t-daily", title: "每日改代码", prompt: "把 b.py 的 x 改成 2 并运行 SCENARIO_EDIT", workspace: ws, schedule: { type: "cron", expr: "0 9 * * *" }, mode: "auto", enabled: true, createdAt: Date.now() - 5 * 86400_000, nextRunAt: due.getTime() },
    { id: "t-upload", title: "上传报告", prompt: "把 a.txt 上传 SCENARIO_UPLOAD", workspace: ws, schedule: { type: "cron", expr: "0 3 1 1 *" }, mode: "auto", enabled: true, createdAt: Date.now(), nextRunAt: Date.now() + 30 * 86400_000 },
  ],
}));

const env = { ...process.env, HOME: path.join(stack.root, "server-home"), HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_TEST_LOOPBACK: "1", HEYCLAUDE_TEST_SECRETS: "memory",
  HEYCLAUDE_TEST_RESUME_URL: stack.serverUrl, HEYCLAUDE_TEST_RESUME_TOKEN: stack.token, HEYCLAUDE_AWAY_TIMEOUT_MS: "8000" } as Record<string, string>;
delete env.ANTHROPIC_BASE_URL;
delete env.ELECTRON_RENDERER_URL;
const app = await electron.launch({ executablePath: require("electron"), args: [path.resolve("."), "--use-mock-keychain"], env });
const page = await app.firstWindow();
page.on("console", (m) => { if (m.type() === "error") console.log("  [console]", m.text()); });
const log = (s: string) => console.log(`[${new Date().toLocaleTimeString()}] ${s}`);
const shot = async (n: string) => { await page.screenshot({ path: `${shots}/${n}.png` }); log(`screenshot ${n}`); };
const tasks = () => JSON.parse(readFileSync(path.join(userData, "servers", "test-schedule", "schedules.json"), "utf8")).tasks as any[];
const task = (id: string) => tasks().find((t) => t.id === id);
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await cond()) return; await page.waitForTimeout(300); }
  throw new Error(`timed out waiting for ${what}`);
}

try {
  // 1. catch-up on launch
  await waitFor("catch-up run to finish", () => task("t-daily")?.lastStatus === "success");
  const d = task("t-daily");
  log(`daily: status=${d.lastStatus} note=${d.lastNote} next=${new Date(d.nextRunAt).toLocaleString()}`);
  log(`b.py after catch-up: ${JSON.stringify(readFileSync(path.join(ws, "b.py"), "utf8"))}`);
  await page.locator(".session-row", { hasText: "每日改代码" }).first().click();
  await page.waitForTimeout(500);
  log(`catch-up notice in session: ${await page.locator(".notice-msg").first().textContent().catch(() => "(none)")}`);
  await shot("s1-catchup-session");

  // 2. unattended run that needs approval
  await page.getByLabel("侧栏服务器").selectOption(":tasks");
  await page.locator(".task-row", { hasText: "上传报告" }).getByRole("button", { name: "立即运行" }).click();
  await waitFor("needs_input", () => task("t-upload")?.lastStatus === "needs_input", 30_000);
  await page.click(".tasks-dialog >> text=关闭");
  await page.waitForTimeout(400);
  log(`sidebar while waiting: ${(await page.locator(".session-row").allTextContents()).map((t) => t.replace(/\s+/g, " ")).join(" | ")}`);
  await shot("s2-needs-input");
  await waitFor("away timeout and finish", () => task("t-upload")?.lastStatus === "success" || task("t-upload")?.lastStatus === "error", 40_000);
  const u = task("t-upload");
  log(`upload: status=${u.lastStatus} note=${u.lastNote}`);
  await page.locator(".session-row", { hasText: "上传报告" }).first().click();
  await page.waitForTimeout(500);
  log(`upload operations: ${(await page.locator('[data-testid="operation-group"]').allTextContents()).map((t) => t.replace(/\s+/g, " ")).join(" | ") || "(none)"}`);
  log(`agent said: ${(await page.locator(".assistant-msg").last().textContent())?.slice(0, 160)}`);
  await shot("s3-after-away");

  // 3. create a task through the form
  await page.getByLabel("侧栏服务器").selectOption(":tasks");
  await page.click("text=＋ 新建任务");
  await page.fill(".task-form input >> nth=0", "每 15 分钟检查");
  await page.fill(".task-form textarea", "看一下有没有新文件");
  await page.selectOption(".task-form select >> nth=0", "every");
  await page.fill(".task-form input[type=number]", "15");
  await page.waitForTimeout(400);
  log(`form preview: ${await page.locator(".preview").textContent()}`);
  await shot("s4-form");
  await page.click(".task-form >> text=保存");
  await page.waitForTimeout(500);
  const created = tasks().find((t) => t.title === "每 15 分钟检查");
  log(`created: ${JSON.stringify(created?.schedule)} next=${created && new Date(created.nextRunAt).toLocaleTimeString()}`);
  await shot("s5-task-list");
} catch (e) {
  console.error("E2E FAILED:", e);
  await shot("s-error");
  process.exitCode = 1;
} finally {
  await app.close(); await stack.stop();
  console.log(`userData=${userData}\nworkspace=${ws}`);
}
