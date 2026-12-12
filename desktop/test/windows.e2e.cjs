// Run on an interactive Windows desktop: node test/windows.e2e.cjs <packaged heyClaude.exe>
// Pass an SSH alias for a disposable Linux host as the second argument to exercise managed deployment.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { _electron } = require("playwright-core");

async function main() {
  assert.equal(process.platform, "win32");
  const executablePath = path.resolve(process.argv[2]);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "heyClaude 中文 测试-"));
  const userData = path.join(root, "profile");
  const app = await _electron.launch({ executablePath, args: [],
    env: { ...process.env, HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_SMOKE_LOGIN_ENV: "present" } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "新会话", exact: true }).waitFor();
    const info = await app.evaluate(({ app }) => ({ packaged: app.isPackaged, arch: process.arch }));
    assert.equal(info.packaged, true);
    const result = await app.evaluate(() => globalThis.__heyclaudeSelfCheck());
    for (const check of [result.serverBundle, result.search, result.loginEnvironment]) assert.equal(check.ok, true, check.error);
    await page.keyboard.press("Control+,");
    await page.getByRole("heading", { name: "设置", exact: true }).waitFor({ timeout: 5000 });
    await page.keyboard.press("Escape");
    await page.evaluate(async () => { await window.heyclaude.saveSettings({ mode: "ask" }); });
    assert.equal((await page.evaluate(() => window.heyclaude.getSettings())).mode, "ask");
    console.log("PASS", info.arch, "packaged UI, Ctrl+comma, settings, search, Git Bash");
    if (process.argv[3]) {
      const id = "windows-linux-test";
      await page.evaluate(async ({ host, id }) => {
        await window.heyclaude.saveSettings({ connections: [{ id, kind: "ssh", name: "Linux 测试服务器", host }],
          selectedConnectionId: id });
      }, { id, host: process.argv[3] });
      const state = await page.evaluate(id => window.heyclaude.connectServer(id), id);
      assert.equal(state.step, "ready", state.message);
      assert.equal(state.isolation, "container");
      console.log("PASS", info.arch, "Linux managed SSH tunnel", state.runtime?.name, state.authStatus);
      const workspace = path.join(root, "我的 项目");
      fs.mkdirSync(workspace);
      fs.writeFileSync(path.join(workspace, "说明.txt"), "Windows workspace\n");
      const open = () => page.evaluate(({ workspace, id }) => window.heyclaude.newSession(workspace, id), { workspace, id });
      if (state.authStatus === "logged-out") {
        await assert.rejects(open, /未登录/);
        console.log("PASS", info.arch, "reported that Linux requires login");
      } else {
        await open();
        console.log("PASS", info.arch, "opened Windows workspace on Linux connection");
      }
    }
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
