// Build desktop first. Only an in-process loopback mock, temporary HOME and the in-memory secret store are used.
import assert from "node:assert/strict";
import { createServer, connect } from "node:net";
import { once } from "node:events";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import type { PluginInfo } from "../src/shared/plugins";
import { WebSocketServer } from "ws";

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "hc-plugin-e2e-")));
const userData = path.join(root, "profile"), home = path.join(root, "home"), workspace = path.join(root, "work");
for (const dir of [userData, home, workspace]) mkdirSync(dir, { mode: 0o700 });
const folder = path.join(userData, "plugins"), example = path.join(folder, "cache-countdown");
const mock = new WebSocketServer({ host: "127.0.0.1", port: 0 });
let application: ElectronApplication | undefined;
let page!: Page;
let turns = 0, connections = 0;
const sink = createServer(socket => { connections++; socket.destroy(); });
const sinkReady = once(sink, "listening");
sink.listen(0, "127.0.0.1");
const audit = (check: string, result: unknown) => console.log(JSON.stringify({ check, result }));
try {
  await Promise.all([once(mock, "listening"), sinkReady]);
  const endpoint = sink.address();
  assert.ok(endpoint && typeof endpoint !== "string");
  const probe = connect(endpoint.port, "127.0.0.1");
  await once(probe, "close");
  assert.equal(connections, 1, "回环计数器的正对照");
  connections = 0;
  const address = mock.address();
  assert.ok(address && typeof address !== "string");
  const serverUrl = "ws://127.0.0.1:" + address.port;
  mock.on("connection", socket => socket.on("message", bytes => {
    const m = JSON.parse(bytes.toString());
    const send = (v: unknown) => socket.send(JSON.stringify(v));
    if (m.type === "hello") send({ type: "ready", sessionId: "plugin-session", model: "Mock", secret: "offline",
      resumed: false, nativeAuto: false, capabilities: {} });
    if (m.type === "user_message") {
      turns++;
      if (turns === 2) {
        send({ type: "permission_request", id: "fixture-request", toolUseId: "fixture-write",
          tool: "mcp__local__write_file", input: { path: "fixture.txt", content: "" } });
        return;
      }
      send({ type: "text_delta", text: "完成" });
      send({ type: "turn_end", subtype: "success" });
    }
    if (m.type === "close_session") socket.close();
  }));
  const profile = { id: "local", name: "回环测试", kind: "direct" as const, authMode: "api-key" as const,
    testLoopback: true as const, apiBaseUrl: "http://127.0.0.1:" + address.port, serverUrl };
  writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ connections: [profile], selectedConnectionId: "local", mode: "ask", autoResume: false }));
  cpSync("plugins-examples/cache-countdown", example, { recursive: true });
  async function launch(safe = false, enabled = true) {
    if (application) await application.close();
    application = await _electron.launch({ executablePath: createRequire(import.meta.url)("electron"),
      args: [path.resolve("."), "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
        "--host-resolver-rules=MAP denied.invalid 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE localhost", ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
        ...(safe ? ["--no-plugins"] : [])],
      env: { PATH: process.env.PATH!, HOME: home, TMPDIR: root, ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
        HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_PLUGINS_DIR: folder, HEYCLAUDE_TEST_SECRETS: "memory", HEYCLAUDE_TEST_LOOPBACK: "1",
        ...(enabled ? { HEYCLAUDE_PLUGINS: "1" } : {}) } });
    for (let i = 0; i < 100; i++) {
      const found = application.windows().find(p => p.url().startsWith("file:") && /\/index\.html$/.test(p.url()));
      if (found) { page = found; break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(page && !page.isClosed(), "找不到主窗口");
    page.setDefaultTimeout(10000);
    await page.waitForFunction(() => !!window.heyclaude);
  }
  async function settings() {
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("tab", { name: "插件", exact: true }).click();
  }
  const closeSettings = () => page.getByRole("button", { name: "关闭设置" }).click();
  async function enable(id: string) {
    await page.locator('[data-plugin="' + id + '"]').getByRole("switch").click();
    const card = page.getByRole("alertdialog");
    assert.match(await card.innerText(), /[a-f0-9]{12}/);
    if (id === "net") assert.match(await card.innerText(), /敏感权限 · 可以访问 example\.com/);
    const confirm = card.getByRole("button", { name: "确认启用" });
    assert.equal(await confirm.evaluate(el => document.activeElement === el), false);
    await confirm.click();
    await card.waitFor({ state: "detached" });
  }
  const count = () => application!.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => w.webContents.getURL().startsWith("heyclaude-plugin:")).length);
  await launch(false, false);
  assert.equal(await count(), 0);
  assert.equal(await page.evaluate(() => !!window.heyPlugins), false);
  assert.doesNotMatch(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content") ?? "", /heyclaude-plugin:/);
  audit("默认关闭", true);
  await launch();
  await settings();
  assert.equal(await count(), 0);
  await enable("cache-countdown");
  await closeSettings();
  const slot = (id: string) => page.locator('[data-plugin-status="' + id + '"] output');
  const output = slot("cache-countdown");
  await output.filter({ hasText: "缓存 —" }).waitFor();
  await page.evaluate(async ({ profile, workspace }) => {
    await window.heyclaude.saveSettings({ connections: [{ ...profile, token: "offline", apiKey: "offline" }], selectedConnectionId: profile.id });
    await window.heyclaude.newSession(workspace, profile.id);
  }, { profile, workspace });
  const input = page.getByTestId("composer-input");
  await input.fill("离线测试");
  await input.press("Enter");
  await output.filter({ hasText: /缓存 (5:00|4:5\d)/ }).waitFor();
  const first = await output.innerText();
  await page.waitForTimeout(1200);
  assert.notEqual(await output.innerText(), first);
  assert.equal(turns, 1);
  audit("确认启用与模拟轮次倒计时", true);
  function fixture(id: string, script: string, permissions = ["ui.statusBar"]) {
    const dir = path.join(folder, id);
    mkdirSync(dir);
    writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ api: 0, id, name: id, version: "0.1.0", permissions, background: "bg.js" }));
    writeFileSync(path.join(dir, "bg.js"), script);
  }
  const load = (name: string) => readFileSync("test/fixtures/plugins/" + name + ".js", "utf8");
  const result = (id: string) => JSON.parse(readFileSync(path.join(userData, "plugins-data", id + ".json"), "utf8")).checks;
  async function action(which: "enable" | "disable", id: string) {
    await page.evaluate(async ({ which, id }) => {
      const p = (await window.heyPlugins!.list()).plugins.find(p => p.id === id)!;
      await window.heyPlugins!.action(which, id, p.hash);
    }, { which, id });
  }
  async function waitRows(predicate: (rows: PluginInfo[]) => boolean) {
    for (let i = 0; i < 100; i++) {
      const rows = await page.evaluate(async () => (await window.heyPlugins!.list()).plugins);
      if (predicate(rows)) return rows;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error("等待插件状态超时");
  }
  async function inspect(ids: string[], label: string) {
    const all = await waitRows(rows => ids.every(id => rows.find(p => p.id === id)?.processId));
    const rows = all.filter(p => ids.includes(p.id));
    const pid = rows[0].processId!;
    assert.ok(rows.every(p => p.processId === pid));
    const memory = await application!.evaluate(({ BrowserWindow, app }, pid) => {
      const win = BrowserWindow.getAllWindows().find(w => w.webContents.getOSProcessId() === pid)!;
      const prefs = (win.webContents as Electron.WebContents & { getLastWebPreferences(): Electron.WebPreferences }).getLastWebPreferences();
      return { kib: app.getAppMetrics().find(p => p.pid === pid)!.memory.workingSetSize,
        sandbox: prefs.sandbox && prefs.contextIsolation && !prefs.nodeIntegration, hidden: !win.isVisible(), page: win.webContents.getURL() };
    }, pid);
    assert.ok(memory.kib > 0 && memory.hidden && memory.sandbox && memory.page.startsWith("heyclaude-plugin:"));
    audit(label, { pid, workers: ids.length, MiB: +(memory.kib / 1024).toFixed(1) });
    return pid;
  }
  const passive = Array.from({ length: 10 }, (_, i) => "passive-" + i);
  for (const id of passive) fixture(id, 'heyclaude.send({type:"statusBar.set",id:"cache-countdown",text:"就绪"})');
  fixture("stuck", "for (;;) {}");
  fixture("flood", 'setInterval(() => { for (let i = 0; i < 100; i++) postMessage("{}"); }, 100)');
  fixture("direct", load("direct").replaceAll("PORT", String(endpoint.port)));
  fixture("principal-a", load("principal"));
  fixture("principal-b", load("principal"));
  fixture("net", `
    const urls = ["https://undeclared.invalid", "http://example.com", "https://127.0.0.1", "https://example.com", "https://claude.ai"];
    const results = {};
    heyclaude.on(m => {
      if (m.type !== "net.response") return;
      results[m.id] = m.error && m.code;
      if (Object.keys(results).length === urls.length) {
        heyclaude.send({type:"storage.set",key:"checks",value:results});
        heyclaude.send({type:"statusBar.set",text:"完成"});
      }
    });
    urls.forEach((url,id) => heyclaude.send({type:"net.fetch", id, url}));
  `, ["ui.statusBar", "net:example.com", "net:claude.ai"]);
  await page.evaluate(() => window.heyPlugins!.list(true));
  for (const id of passive.slice(0, 2)) await action("enable", id);
  const trio = ["cache-countdown", ...passive.slice(0, 2)];
  const shared = await inspect(trio, "示例与两个被动插件");
  assert.equal(await count(), 1);
  // Three chips, side by side in the composer's options row.
  const chips = await page.locator(".plugin-chip[data-plugin-status]").evaluateAll(els => els.map(el => Math.round(el.getBoundingClientRect().top)));
  assert.equal(chips.length, 3);
  assert.equal(new Set(chips).size, 1);
  assert.equal(await page.locator(".composer-options .plugin-chips").count(), 1);
  const defaultCsp = readFileSync("src/renderer/index.html", "utf8").match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)![1];
  assert.equal(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content"), defaultCsp);
  assert.equal(await page.locator('iframe[src^="heyclaude-plugin:"]').count(), 0);
  const before = await output.innerText();
  const start = Date.now();
  await action("enable", "stuck");
  await input.fill("仍可输入");
  async function stopped(id: string, reason: string) {
    await waitRows(rows => rows.some(p => p.id === id && p.status === "stopped" && p.reason?.includes(reason)));
  }
  await stopped("stuck", "无响应");
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 5500 && elapsed < 9500);
  assert.notEqual(await output.innerText(), before);
  assert.equal(await input.inputValue(), "仍可输入");
  audit("单 Worker 无响应停用", { ms: elapsed });
  await action("enable", "flood");
  await stopped("flood", "50");
  assert.equal(await inspect(trio, "洪水和心跳超时后幸存者"), shared);
  for (const id of ["direct", "principal-b", "principal-a", "net"]) {
    if (id === "net") {
      await settings();
      await page.locator('[data-plugin="net"]').getByText(/独立进程/).waitFor();
      assert.equal(await page.locator('[data-plugin="cache-countdown"]').getByText(/独立进程/).count(), 0);
      await enable(id);
      await closeSettings();
    } else await action("enable", id);
    await waitRows(rows => rows.find(p => p.id === id)?.value?.text.includes("完成") ?? false);
  }
  const { probes, violations } = result("direct");
  assert.equal(Object.keys(probes).length, 9);
  assert.ok(Object.values(probes).every(v => v !== "allowed"));
  assert.ok(violations.includes("connect-src"));
  assert.ok(violations.includes("require-trusted-types-for"));
  assert.ok(violations.includes("trusted-types"));
  audit("Worker 直接联网与嵌套调用", { probes, violations });
  assert.equal(connections, 0);
  const a = result("principal-a"), b = result("principal-b");
  for (const data of [a, b]) { assert.equal(data.origin, "null"); assert.equal(data.literalUrl, "undefined"); assert.deepEqual(data.globals, []); }
  assert.equal(a.broadcast, false);
  for (const name of ["locks", "indexedDB", "caches"]) assert.ok(["empty", "denied"].includes(a[name]));
  assert.equal(await inspect(["principal-a", "principal-b"], "跨插件验证"), shared);
  audit("两个 Worker 的来源与存储", { a, b });
  assert.deepEqual(result("net"), { 0: "denied", 1: "denied", 2: "denied", 3: "denied", 4: "denied" });
  assert.equal(connections, 0);
  const isolated = await inspect(["net"], "独立进程");
  assert.notEqual(isolated, shared);
  assert.equal(await count(), 2);
  // Retain thread metadata only. The trace stays in memory and never records plugin payloads to disk.
  const cdp = await page.context().newCDPSession(page);
  const threads = new Map<number, Set<number>>();
  cdp.on("Tracing.dataCollected", ({ value }) => {
    for (const record of value) {
      const entry = record as unknown as { name: string; args?: { name?: string }; pid: number; tid: number };
      if (entry.name !== "thread_name" || !/DedicatedWorker/i.test(entry.args?.name ?? "")) continue;
      const tids = threads.get(entry.pid) ?? new Set<number>();
      tids.add(entry.tid);
      threads.set(entry.pid, tids);
    }
  });
  await cdp.send("Tracing.start", { categories: "-*,devtools.timeline" });
  await page.waitForTimeout(2200);
  const complete = new Promise(resolve => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.end");
  await complete;
  await cdp.detach();
  audit("Chromium 专用 Worker 线程数", { shared: threads.get(shared)?.size, dedicated: threads.get(isolated)?.size });
  // At least the six running workers; a thread of a worker terminated just before may still be in the trace.
  assert.ok((threads.get(shared)?.size ?? 0) >= 6);
  assert.equal(threads.get(isolated)?.size, 1);
  audit("主进程五项拒绝、直接访问探针 TCP 连接数", connections);
  for (const id of ["direct", "principal-a", "principal-b"]) await action("disable", id);
  async function crash(pid: number) {
    await application!.evaluate(({ BrowserWindow }, pid) => {
      BrowserWindow.getAllWindows().find(w => w.webContents.getOSProcessId() === pid)!.webContents.forcefullyCrashRenderer();
    }, pid);
  }
  await crash(shared);
  await waitRows(rows => rows.some(p => p.id === "cache-countdown" && !!p.processId && p.processId !== shared && !!p.value));
  const replacement = await inspect(trio, "共享进程崩溃恢复");
  assert.notEqual(replacement, shared);
  assert.equal(await inspect(["net"], "独立进程继续运行"), isolated);
  await crash(replacement);
  for (const id of trio) await stopped(id, "插件进程退出");
  assert.equal(await count(), 1);
  audit("60 秒内第二次崩溃保持停止", true);
  for (let i = 0; i < passive.length; i++) {
    const id = passive[i];
    await action("enable", id);
    await waitRows(rows => rows.find(p => p.id === id)?.value?.text.includes("就绪") ?? false);
    if ([1, 3, 10].includes(i + 1)) await inspect(passive.slice(0, i + 1), "被动插件工作集");
  }
  async function simulateMemoryPressure(pid: number) {
    await application!.evaluate(({ app }, pid) => {
      const original = app.getAppMetrics;
      app.getAppMetrics = () => {
        app.getAppMetrics = original;
        return original.call(app).map(p => p.pid === pid
          ? { ...p, memory: { ...p.memory, workingSetSize: 310000 } } : p);
      };
    }, pid);
  }
  const ten = await inspect(passive, "内存停用前");
  await simulateMemoryPressure(ten);
  await stopped(passive[9], "300 MB");
  const survivors = await inspect(passive.slice(0, 9), "模拟超限后恢复");
  assert.notEqual(survivors, ten);
  await simulateMemoryPressure(isolated);
  await stopped("net", "150 MB");
  assert.equal(await count(), 1);
  await action("enable", "net");
  await action("enable", "cache-countdown");
  await input.fill("验证审批区域");
  await input.press("Enter");
  await page.getByTestId("approval-dock-active").waitFor();
  assert.equal(await page.locator(".plugin-chips").count(), 1);
  assert.equal(await page.locator(".plugin-chips").isVisible(), false);
  audit("审批卡出现时插件栏隐藏", true);
  appendFileSync(path.join(example, "background.js"), "\n");
  await launch();
  await settings();
  await page.locator('[data-plugin="cache-countdown"]').getByText("需要重新确认").first().waitFor();
  assert.equal(await count(), 2);
  audit("哈希变化后停止加载", true);
  await launch(true);
  await settings();
  await page.getByText("本次以安全模式启动").waitFor();
  assert.equal(await count(), 0);
  audit("安全模式", true);
  await page.getByRole("button", { name: "停用全部插件" }).click();
  await waitRows(rows => rows.every(p => p.status === "disabled"));
  await launch();
  assert.equal(await count(), 0);
  audit("停用全部后重启", true);
} catch (error) {
  console.error("插件 E2E 失败", error instanceof Error ? error.message.slice(0, 400) : "未知错误");
  throw error;
} finally {
  await application?.close();
  for (const client of mock.clients) client.terminate();
  mock.close();
  sink.close();
  rmSync(root, { recursive: true, force: true });
}
