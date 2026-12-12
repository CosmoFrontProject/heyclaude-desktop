// Embedded terminal through the real Electron app: the header button opens a shell in the session's folder, keys
// reach it, and "在终端运行" types a reply's command in without running it.
//   npx electron-vite build && npx tsx test/terminal.e2e.ts
// Starts its own mock API and local server; temporary HOME and data folder; the window is shown inactive.
import { _electron as electron } from "playwright-core";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { startE2EStack } from "./fixtures/e2e-stack";

const require = createRequire(import.meta.url);
const stack = await startE2EStack();
const userData = path.join(stack.root, "userData"), home = path.join(stack.root, "home"), ws = path.join(stack.root, "ws");
for (const dir of [userData, home, ws]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(path.join(ws, "README.md"), "# demo\n");
writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ connections: [{ id: "first", name: "测试", testLoopback: true, kind: "direct", authMode: "api-key",
  apiBaseUrl: stack.mockUrl, serverUrl: stack.serverUrl }], selectedConnectionId: "first", mode: "auto", lastWorkspace: ws }));
const env = { ...process.env, HOME: home, HEYCLAUDE_USER_DATA: userData, HEYCLAUDE_TEST_LOOPBACK: "1", HEYCLAUDE_TEST_SECRETS: "memory" } as Record<string, string>;
for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "HEYCLAUDE_SERVER", "HEYCLAUDE_TOKEN", "ELECTRON_RENDERER_URL"]) delete env[name];
const app = await electron.launch({ executablePath: require("electron"), args: [path.resolve("."), ...(process.platform === "darwin" ? ["--use-mock-keychain"] : [])], env });
const results: Array<[string, boolean]> = [];
const check = (name: string, ok: boolean) => { results.push([name, ok]); console.log(`${ok ? "PASS" : "FAIL"} ${name}`); };
try {
  const page = await app.firstWindow({ timeout: 20_000 });
  page.setDefaultTimeout(20_000);
  const tid = (id: string) => page.locator(`[data-testid="${id}"]`);
  const screen = () => page.locator(".terminal-panel .xterm-rows").innerText().catch(() => "");
  const waitFor = async (what: string, cond: () => Promise<boolean>, ms = 30_000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await page.waitForTimeout(200)) if (await cond()) return;
    throw new Error(`timed out waiting for ${what}`);
  };
  await page.waitForFunction(() => !!window.heyclaude);
  await page.evaluate(async (server) => {
    await window.heyclaude.saveSettings({ connections: [{ id: "first", name: "测试", testLoopback: true, kind: "direct", authMode: "api-key",
      apiKey: "mock-api-key", apiBaseUrl: server.mockUrl, serverUrl: server.serverUrl, token: server.token }], selectedConnectionId: "first" });
  }, { mockUrl: stack.mockUrl, serverUrl: stack.serverUrl, token: stack.token });
  await page.evaluate((folder) => window.heyclaude.newSession(folder, "first"), ws);
  await tid("composer-input").waitFor();
  await tid("composer-input").fill("SCENARIO_MARKDOWN");
  await tid("composer-input").press("Enter");
  await waitFor("the reply's bash block", async () => await tid("run-in-terminal").count() > 0, 60_000);

  check("the header has a terminal button, closed at first", await tid("terminal-toggle").getAttribute("aria-expanded") === "false" && !await tid("terminal-panel").count());
  await tid("terminal-toggle").click();
  await tid("terminal-panel").waitFor();
  await waitFor("the shell's first prompt", async () => (await screen()).trim().length > 0);
  check("the panel shows the session's folder", (await page.locator(".terminal-cwd").innerText()).endsWith(path.basename(ws)));
  await page.locator(".terminal-panel .xterm").click();
  await page.keyboard.type("echo e2e-$((6*7)) && pwd");
  await page.keyboard.press("Enter");
  await waitFor("typed command output", async () => (await screen()).includes("e2e-42"));
  check("keys reach the shell, which runs in the workspace", (await screen()).includes(path.basename(ws)));

  await tid("run-in-terminal").first().click();
  await waitFor("the command typed in", async () => (await screen()).includes("hello from the workspace"));
  await page.waitForTimeout(1500);
  const typed = await screen();
  // The command line shows `printf 'hello from the workspace\n'`; its output (the bare line) must not be there yet.
  check("在终端运行 types the command in without running it", typed.split("\n").filter((line) => line.trim() === "hello from the workspace").length === 0);
  if (process.env.HC_SHOTS_DIR) await page.screenshot({ path: path.join(process.env.HC_SHOTS_DIR, "terminal-typed.png") });
  await page.locator(".terminal-panel .xterm").click();
  await page.keyboard.press("Enter");
  await waitFor("the command run by the user's Enter", async () => (await screen()).split("\n").some((line) => line.trim() === "hello from the workspace"));
  check("pressing Enter runs it", true);

  await tid("terminal-hide").click();
  check("hiding keeps the shell", !await tid("terminal-panel").count());
  await tid("terminal-toggle").click();
  await waitFor("the same shell again", async () => (await screen()).includes("e2e-42"));
  check("reopening shows the same shell and its output", true);
} catch (error) {
  check(`no error (${(error as Error).message})`, false);
} finally {
  await app.close().catch(() => {});
  await stack.stop();
}
const failed = results.filter(([, ok]) => !ok);
console.log(`${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
